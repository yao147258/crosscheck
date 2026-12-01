import { defineTool, type AgentTool } from '@crosscheck/agent';
import { DispositionsFileSchema, RunResultSchema, type DispositionsFile, type ExpectationStatus, type RunResult } from '@crosscheck/core';
import { estimateTokens } from '@crosscheck/models';
import { loadRunDisplay } from '@crosscheck/report';
import { RunStore } from '@crosscheck/runner';
import { listRuns, loadCaseOverview, loadClauseRows, loadStatus, type ProjectStatus, type ReadonlyReviewContext } from '@crosscheck/tui';
import { z } from 'zod';

/** 聊天只读工具的统一上限；超出时截断并标记，便于模型说明“仅列出前 N 条”。 */
export const CHAT_TOOL_LIMITS = {
  listRows: 300,
  problemRows: 60,
  reasoningChars: 600,
  textChars: 400,
  stepSummaryChars: 120,
  runHistoryScan: 50,
} as const;

export type ChatToolContext = ReadonlyReviewContext;

const message = (error: unknown): string => error instanceof Error ? error.message : String(error);

export function truncateText(text: string, max: number): string {
  const chars = [...text];
  return chars.length > max ? `${chars.slice(0, max).join('')}…（已截断）` : text;
}

/** 按 README 工作流从状态推导候选下一步命令；只作建议，不执行。 */
export function deriveNextSteps(status: ProjectStatus): string[] {
  if (status.profile.total === null || status.clauses.total === null || status.cases.total === null) return ['先人工检查损坏或无法读取的工件（/status 可查看诊断）'];
  if (status.profile.pending !== null && status.profile.pending > 0) return ['/review profile'];
  if (status.clauses.total === 0) return ['/reqs'];
  if (status.clauses.pending !== null && status.clauses.pending > 0) return ['/review clauses'];
  if (status.cases.total === 0) return ['/plan'];
  if (status.cases.pending !== null && status.cases.pending > 0) return ['/review cases'];
  if (status.latestRun.state !== 'ready') return status.latestRun.state === 'corrupt' ? ['/status', '/run'] : ['/run'];
  if (status.latestRun.pendingDispositions > 0) return ['/review results'];
  return ['/report', '/run'];
}

export async function loadProjectStatus(context: ChatToolContext): Promise<ProjectStatus & { nextSteps: string[] }> {
  const status = await loadStatus(context);
  return { ...status, nextSteps: deriveNextSteps(status) };
}

export interface ClauseOverviewItem { id: string; module: string; status: 'active' | 'unclear'; approval: string; text: string }
export interface RequirementsOverview { available: true; modules: string[]; total: number; truncated: boolean; issues: string[]; clauses: ClauseOverviewItem[] }
export type RequirementsOverviewResult = RequirementsOverview | { available: false; reason: string };

export async function loadRequirementsOverview(context: ChatToolContext, module?: string): Promise<RequirementsOverviewResult> {
  let modules: string[];
  try { modules = module === undefined ? await context.artifacts.listModules('requirements') : [module]; }
  catch (error) { return { available: false, reason: `模块名不合法：${message(error)}` }; }
  const issues: string[] = [];
  const clauses: ClauseOverviewItem[] = [];
  for (const name of modules) {
    try {
      for (const row of await loadClauseRows(context, name)) {
        if (row.clause.status === 'removed') continue;
        clauses.push({ id: row.clause.id, module: name, status: row.clause.status, approval: row.approval, text: truncateText(row.clause.text, CHAT_TOOL_LIMITS.textChars) });
      }
    } catch (error) {
      if (module !== undefined) return { available: false, reason: `模块名不合法：${message(error)}` };
      issues.push(`${name}：${message(error)}`);
    }
  }
  return { available: true, modules, total: clauses.length, truncated: clauses.length > CHAT_TOOL_LIMITS.listRows, issues, clauses: clauses.slice(0, CHAT_TOOL_LIMITS.listRows) };
}

export interface CaseOverviewItem { id: string; module: string; approval: string; summary: string; expectations: number; covers: string[] }
export interface CasesOverview { available: true; modules: string[]; total: number; truncated: boolean; issues: string[]; cases: CaseOverviewItem[] }
export type CasesOverviewResult = CasesOverview | { available: false; reason: string };

export async function loadCasesOverview(context: ChatToolContext, module?: string): Promise<CasesOverviewResult> {
  let modules: string[];
  try { modules = module === undefined ? await context.artifacts.listModules('cases') : [module]; }
  catch (error) { return { available: false, reason: `模块名不合法：${message(error)}` }; }
  const issues: string[] = [];
  const cases: CaseOverviewItem[] = [];
  for (const name of modules) {
    try {
      for (const row of (await loadCaseOverview(context, name)).rows) {
        cases.push({ id: row.testCase.id, module: name, approval: row.approval, summary: truncateText(row.testCase.steps[0] ?? '', CHAT_TOOL_LIMITS.stepSummaryChars), expectations: row.testCase.expectations.length, covers: [...row.testCase.covers] });
      }
    } catch (error) {
      if (module !== undefined) return { available: false, reason: `模块名不合法：${message(error)}` };
      issues.push(`${name}：${message(error)}`);
    }
  }
  return { available: true, modules, total: cases.length, truncated: cases.length > CHAT_TOOL_LIMITS.listRows, issues, cases: cases.slice(0, CHAT_TOOL_LIMITS.listRows) };
}

export interface RunsOverviewItem { runId: string; start?: string; end?: string | null; status?: 'pending' | 'running' | 'completed' | 'aborted'; selectedCases?: number; error?: string }

export async function loadRunsOverview(context: ChatToolContext, limit = 10): Promise<RunsOverviewItem[]> {
  const ids = (await listRuns(context)).slice(0, Math.min(Math.max(limit, 1), 50));
  const items: RunsOverviewItem[] = [];
  for (const runId of ids) {
    try {
      const run = await RunStore.load(context.artifacts, runId);
      items.push({ runId, start: run.manifest.start, end: run.manifest.end, status: run.manifest.status, selectedCases: run.manifest.selectedCaseIds.length });
    } catch (error) { items.push({ runId, error: message(error) }); }
  }
  return items;
}

async function latestCompletedRunId(context: ChatToolContext, ids: readonly string[], exclude?: string): Promise<string | undefined> {
  for (const runId of ids.slice(0, CHAT_TOOL_LIMITS.runHistoryScan)) {
    if (runId === exclude) continue;
    try { if ((await RunStore.load(context.artifacts, runId)).manifest.status === 'completed') return runId; } catch { /* 单条损坏不阻断查找 */ }
  }
  return undefined;
}

export interface RunProblemRow {
  caseId: string; attempt: number; expectationId: string; expectationText?: string; status: ExpectationStatus;
  executorReasoning: string | null; reviewerReasoning: string | null;
  disposition?: { decision: string; by: string; at: string };
  suggestions: string[]; drift: string[]; reliabilityErrors: string[];
}
export interface RunReportView {
  available: true; runId: string; start: string; end: string | null; status: 'completed'; resultStatus: ExpectationStatus;
  counts: Record<ExpectationStatus, number>; cases: number; pendingDispositions: number;
  problems: RunProblemRow[]; totalProblems: number; truncated: boolean; displayAvailable: boolean;
}
export interface RunReportUnavailable { available: false; reason: string; runId?: string; status?: string; latestCompletedRunId?: string }
export type RunReportResult = RunReportView | RunReportUnavailable;

const countStatuses = (result: RunResult): Record<ExpectationStatus, number> => {
  const counts: Record<ExpectationStatus, number> = { PASS: 0, FAIL: 0, DISPUTED: 0, UNCLEAR: 0, BLOCKED: 0 };
  for (const item of result.cases) counts[item.status]++;
  return counts;
};

export async function loadRunReport(context: ChatToolContext, runId?: string): Promise<RunReportResult> {
  const ids = await listRuns(context);
  // 显式指定运行 ID 时仍走装载校验，以便区分“没有历史”与“该运行不可用”。
  if (ids.length === 0 && runId === undefined) return { available: false, reason: '还没有运行记录' };
  const target = runId ?? ids[0]!;
  let run: RunStore;
  try { run = await RunStore.load(context.artifacts, target); }
  catch (error) { return { available: false, runId: target, reason: `运行不可用：${message(error)}` }; }
  if (run.manifest.status !== 'completed') {
    return { available: false, runId: target, status: run.manifest.status, reason: '运行尚未完成，没有可汇总的结果', latestCompletedRunId: await latestCompletedRunId(context, ids, target) };
  }
  let result: RunResult;
  try {
    const saved = await context.artifacts.readJson(`runs/${target}/results.json`, RunResultSchema);
    if (!saved) return { available: false, runId: target, status: run.manifest.status, reason: '运行汇总缺失，可执行 /report 重建后重试' };
    result = saved;
  } catch (error) { return { available: false, runId: target, status: run.manifest.status, reason: `运行汇总无法读取：${message(error)}` }; }
  let display: Awaited<ReturnType<typeof loadRunDisplay>> | undefined;
  try { display = await loadRunDisplay(context.artifacts, run); } catch { display = undefined; }
  let dispositions: DispositionsFile | undefined;
  try {
    const saved = await context.artifacts.readJson(`runs/${target}/dispositions.json`, DispositionsFileSchema);
    dispositions = saved && saved.runId === target ? saved : undefined;
  } catch { dispositions = undefined; }
  const problems: RunProblemRow[] = [];
  let pendingDispositions = 0;
  for (const item of result.cases) {
    const displayCase = display?.cases.find((testCase) => testCase.id === item.caseId);
    for (const expectation of item.expectations) {
      if (expectation.status === 'PASS') continue;
      const disposition = dispositions?.items.find((entry) => entry.caseId === item.caseId && entry.expectationId === expectation.expectationId);
      if ((expectation.status === 'FAIL' || expectation.status === 'DISPUTED') && !disposition) pendingDispositions++;
      const text = displayCase?.expectations.find((entry) => entry.id === expectation.expectationId)?.text;
      problems.push({
        caseId: item.caseId, attempt: item.attempt, expectationId: expectation.expectationId, status: expectation.status,
        ...(text === undefined ? {} : { expectationText: truncateText(text, CHAT_TOOL_LIMITS.textChars) }),
        executorReasoning: expectation.executor ? truncateText(expectation.executor.reasoning, CHAT_TOOL_LIMITS.reasoningChars) : null,
        reviewerReasoning: expectation.reviewer ? truncateText(expectation.reviewer.reasoning, CHAT_TOOL_LIMITS.reasoningChars) : null,
        ...(disposition === undefined ? {} : { disposition: { decision: disposition.decision, by: disposition.by, at: disposition.at } }),
        suggestions: item.suggestions.slice(0, 5).map((entry) => truncateText(entry, 300)),
        drift: item.drift.slice(0, 5).map((entry) => truncateText(entry, 300)),
        reliabilityErrors: item.reliability.errors.slice(0, 5).map((entry) => truncateText(entry, 300)),
      });
    }
  }
  return {
    available: true, runId: target, start: run.manifest.start, end: run.manifest.end, status: 'completed',
    resultStatus: result.status, counts: countStatuses(result), cases: result.cases.length, pendingDispositions,
    problems: problems.slice(0, CHAT_TOOL_LIMITS.problemRows), totalProblems: problems.length, truncated: problems.length > CHAT_TOOL_LIMITS.problemRows,
    displayAvailable: display !== undefined,
  };
}

/** 工具 JSON Schema 也占用窗口；压缩检查与输出上限估算共用该值。 */
export function estimateToolSchemaTokens(tools: readonly AgentTool[]): number {
  return estimateTokens([tools.map((item) => z.toJSONSchema(item.input, { io: 'input' }))]);
}

export function createChatTools(context: ChatToolContext): AgentTool[] {
  return [
    defineTool({ name: 'project_status', category: 'project', description: '查询项目当前阶段、画像/条款/用例确认情况、最新运行状态，并给出候选下一步命令。', input: z.object({}), execute: async () => loadProjectStatus(context) }),
    defineTool({ name: 'list_runs', category: 'project', description: '列出最近的测试运行（ID、开始时间、状态、选中用例数）。', input: z.object({ limit: z.number().int().min(1).max(50).optional() }), execute: async (input) => loadRunsOverview(context, input.limit ?? 10) }),
    defineTool({ name: 'run_report', category: 'project', description: '查询一次运行的结果汇总与问题预期；默认最新运行。', input: z.object({ runId: z.string().optional() }), execute: async (input) => loadRunReport(context, input.runId) }),
    defineTool({ name: 'list_requirements', category: 'project', description: '列出需求条款及其确认状态；可按模块过滤。', input: z.object({ module: z.string().optional() }), execute: async (input) => loadRequirementsOverview(context, input.module) }),
    defineTool({ name: 'list_cases', category: 'project', description: '列出测试用例及其确认状态与覆盖条款；可按模块过滤。', input: z.object({ module: z.string().optional() }), execute: async (input) => loadCasesOverview(context, input.module) }),
  ];
}
