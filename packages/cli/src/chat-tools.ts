import { defineTool, type AgentTool } from '@crosscheck/agent';
import { CaseIdSchema, CaseResultSchema, DispositionsFileSchema, RunResultSchema, isScriptedCase, type CaseResult, type DispositionsFile, type ExpectationStatus, type RunResult } from '@crosscheck/core';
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
        // scripted 用例的步骤是结构化对象，摘要改为步骤/预期计数；ai 用例保持首步文本。
        const summary = isScriptedCase(row.testCase)
          ? `结构化脚本：${row.testCase.steps.length} 步`
          : truncateText(row.testCase.steps[0] ?? '', CHAT_TOOL_LIMITS.stepSummaryChars);
        cases.push({ id: row.testCase.id, module: name, approval: row.approval, summary, expectations: row.testCase.expectations.length, covers: [...row.testCase.covers] });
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
  /** deterministic 形态的确定性求值说明；dual-model 为 null */
  engineDetail: string | null;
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
  const counts: Record<ExpectationStatus, number> = { PASS: 0, FAIL: 0, DISPUTED: 0, UNCLEAR: 0, UNRESOLVED: 0, ERROR: 0, BLOCKED: 0 };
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
        executorReasoning: expectation.determination === 'dual-model' && expectation.executor ? truncateText(expectation.executor.reasoning, CHAT_TOOL_LIMITS.reasoningChars) : null,
        reviewerReasoning: expectation.determination === 'dual-model' && expectation.reviewer ? truncateText(expectation.reviewer.reasoning, CHAT_TOOL_LIMITS.reasoningChars) : null,
        engineDetail: expectation.determination === 'deterministic' ? truncateText(expectation.engine.detail, CHAT_TOOL_LIMITS.reasoningChars) : null,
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

export interface RunComparisonSide { runId: string; start: string; resultStatus: ExpectationStatus; counts: Record<ExpectationStatus, number> }
export interface CaseChange { caseId: string; change: 'added' | 'removed' | 'changed'; from?: ExpectationStatus; to?: ExpectationStatus }
export interface ExpectationChange { caseId: string; expectationId: string; change: 'regressed' | 'fixed' | 'changed' | 'added' | 'removed'; from?: ExpectationStatus; to?: ExpectationStatus }
export interface RunComparison { available: true; base: RunComparisonSide; current: RunComparisonSide; cases: CaseChange[]; expectations: ExpectationChange[]; truncated: boolean }
export type RunComparisonResult = RunComparison | { available: false; reason: string };

/** 同一用例的多次尝试取 attempt 最大者。 */
function latestAttempts(result: RunResult): Map<string, CaseResult> {
  const map = new Map<string, CaseResult>();
  for (const item of result.cases) {
    const previous = map.get(item.caseId);
    if (!previous || item.attempt > previous.attempt) map.set(item.caseId, item);
  }
  return map;
}

async function completedRun(context: ChatToolContext, runId: string): Promise<{ run: RunStore; result: RunResult }> {
  const run = await RunStore.load(context.artifacts, runId);
  if (run.manifest.status !== 'completed') throw new Error(`运行 ${runId} 尚未完成`);
  const result = await context.artifacts.readJson(`runs/${runId}/results.json`, RunResultSchema);
  if (!result) throw new Error(`运行 ${runId} 的汇总缺失`);
  return { run, result };
}

/** 新→旧列出最近 50 次已完成运行；损坏运行跳过。 */
async function completedRunIds(context: ChatToolContext): Promise<string[]> {
  const completed: string[] = [];
  const ids = await listRuns(context);
  for (const runId of ids.slice(0, CHAT_TOOL_LIMITS.runHistoryScan)) {
    try { if ((await RunStore.load(context.artifacts, runId)).manifest.status === 'completed') completed.push(runId); } catch { /* 跳过损坏运行 */ }
  }
  return completed;
}

export async function loadRunsComparison(context: ChatToolContext, baseRunId?: string, currentRunId?: string): Promise<RunComparisonResult> {
  const completed = await completedRunIds(context);
  // base 必须早于 current；单侧指定时按时间方向补齐，避免 regressed/fixed 语义反转。
  const missing = (runId: string): RunComparisonResult => ({ available: false, reason: `运行 ${runId} 不存在、尚未完成或超出最近 ${CHAT_TOOL_LIMITS.runHistoryScan} 次扫描范围` });
  let baseKey: string;
  let currentKey: string;
  if (baseRunId === undefined && currentRunId === undefined) {
    if (completed.length < 2) return { available: false, reason: '至少需要两次已完成运行才能对比' };
    currentKey = completed[0]!;
    baseKey = completed[1]!;
  } else if (currentRunId === undefined) {
    const index = completed.indexOf(baseRunId!);
    if (index < 0) return missing(baseRunId!);
    if (index === 0) return { available: false, reason: `运行 ${baseRunId!} 之后没有更新的已完成运行可对比` };
    baseKey = baseRunId!;
    currentKey = completed[index - 1]!;
  } else if (baseRunId === undefined) {
    const index = completed.indexOf(currentRunId);
    if (index < 0) return missing(currentRunId);
    if (index === completed.length - 1) return { available: false, reason: `运行 ${currentRunId} 之前没有更早的已完成运行可对比` };
    baseKey = completed[index + 1]!;
    currentKey = currentRunId;
  } else {
    if (baseRunId === currentRunId) return { available: false, reason: '两次运行不能相同' };
    const baseIndex = completed.indexOf(baseRunId);
    const currentIndex = completed.indexOf(currentRunId);
    if (baseIndex >= 0 && currentIndex >= 0 && baseIndex < currentIndex) return { available: false, reason: 'base 运行必须早于 current 运行' };
    baseKey = baseRunId;
    currentKey = currentRunId;
  }
  let baseRun: { run: RunStore; result: RunResult };
  let currentRun: { run: RunStore; result: RunResult };
  try { baseRun = await completedRun(context, baseKey); currentRun = await completedRun(context, currentKey); }
  catch (error) { return { available: false, reason: message(error) }; }
  const baseCases = latestAttempts(baseRun.result);
  const currentCases = latestAttempts(currentRun.result);
  const cases: CaseChange[] = [];
  for (const caseId of new Set([...baseCases.keys(), ...currentCases.keys()])) {
    const before = baseCases.get(caseId);
    const after = currentCases.get(caseId);
    if (!before) cases.push({ caseId, change: 'added', to: after!.status });
    else if (!after) cases.push({ caseId, change: 'removed', from: before.status });
    else if (before.status !== after.status) cases.push({ caseId, change: 'changed', from: before.status, to: after.status });
  }
  const failed = (status: ExpectationStatus): boolean => status === 'FAIL' || status === 'DISPUTED';
  const expectations: ExpectationChange[] = [];
  for (const [caseId, before] of baseCases) {
    const after = currentCases.get(caseId);
    if (!after) continue;
    const beforeMap = new Map(before.expectations.map((item) => [item.expectationId, item.status]));
    const afterMap = new Map(after.expectations.map((item) => [item.expectationId, item.status]));
    for (const expectationId of new Set([...beforeMap.keys(), ...afterMap.keys()])) {
      const from = beforeMap.get(expectationId);
      const to = afterMap.get(expectationId);
      if (from === undefined) expectations.push({ caseId, expectationId, change: 'added', to: to! });
      else if (to === undefined) expectations.push({ caseId, expectationId, change: 'removed', from });
      else if (from !== to) {
        const change = !failed(from) && failed(to) ? 'regressed' : failed(from) && !failed(to) ? 'fixed' : 'changed';
        expectations.push({ caseId, expectationId, change, from, to });
      }
    }
  }
  const side = (runId: string): RunComparisonSide => {
    const item = runId === baseKey ? baseRun : currentRun;
    return { runId, start: item.run.manifest.start, resultStatus: item.result.status, counts: countStatuses(item.result) };
  };
  const truncate = <T>(items: T[]): { items: T[]; truncated: boolean } => ({ items: items.slice(0, 100), truncated: items.length > 100 });
  const caseResult = truncate(cases);
  const expectationResult = truncate(expectations);
  return {
    available: true, base: side(baseKey), current: side(currentKey),
    cases: caseResult.items, expectations: expectationResult.items, truncated: caseResult.truncated || expectationResult.truncated,
  };
}

export interface CaseHistoryAttempt { attempt: number; status: ExpectationStatus; expectations: Array<{ expectationId: string; status: ExpectationStatus }>; reliabilityErrors: number; suggestions: number }
export interface CaseHistoryRun { runId: string; start: string; attempts: CaseHistoryAttempt[] }
export interface CaseHistory { available: true; caseId: string; runs: CaseHistoryRun[]; truncated: boolean }
export type CaseHistoryResult = CaseHistory | { available: false; reason: string };

const historyAttempt = (item: CaseResult): CaseHistoryAttempt => ({
  attempt: item.attempt, status: item.status,
  expectations: item.expectations.map((expectation) => ({ expectationId: expectation.expectationId, status: expectation.status })),
  reliabilityErrors: item.reliability.errors.length, suggestions: item.suggestions.length,
});

export async function loadCaseHistory(context: ChatToolContext, caseId: string, limit = 10): Promise<CaseHistoryResult> {
  if (!CaseIdSchema.safeParse(caseId).success) return { available: false, reason: `用例 ID 不合法：${caseId}` };
  const capped = Math.min(Math.max(limit, 1), 30);
  const ids = await listRuns(context);
  const runs: CaseHistoryRun[] = [];
  for (const runId of ids.slice(0, CHAT_TOOL_LIMITS.runHistoryScan)) {
    if (runs.length >= capped) break;
    try {
      const run = await RunStore.load(context.artifacts, runId);
      if (run.manifest.status !== 'completed') continue;
      const result = await context.artifacts.readJson(`runs/${runId}/results.json`, RunResultSchema);
      if (!result) continue;
      const summary = result.cases.find((item) => item.caseId === caseId);
      if (!summary) continue;
      // 多次尝试保存在真实提交点目录中；results.json 只保留最高一次尝试。
      const root = `runs/${runId}/cases/${caseId}/attempts`;
      const names = (await context.artifacts.list(root)).filter((name) => /^[1-9]\d*$/.test(name)).map(Number).sort((a, b) => a - b);
      const attempts: CaseHistoryAttempt[] = [];
      for (const attempt of names) {
        try {
          const saved = await context.artifacts.readJson(`${root}/${attempt}/result.json`, CaseResultSchema);
          if (saved) attempts.push(historyAttempt(saved));
        } catch { /* 单条损坏尝试跳过 */ }
      }
      // 老数据或简化数据没有 attempts 目录时，退回汇总中的那一条。
      const effective = names.length === 0 ? [historyAttempt(summary)] : attempts;
      if (!effective.length) continue;
      runs.push({ runId, start: run.manifest.start, attempts: effective });
    } catch { /* 单条损坏运行不阻断趋势查询 */ }
  }
  return { available: true, caseId, runs, truncated: runs.length >= capped };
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
    defineTool({ name: 'compare_runs', category: 'project', description: '对比两次已完成运行的状态变化，默认最近两次。', input: z.object({ baseRunId: z.string().optional(), currentRunId: z.string().optional() }), execute: async (input) => loadRunsComparison(context, input.baseRunId, input.currentRunId) }),
    defineTool({ name: 'case_history', category: 'project', description: '查询某用例最近若干次运行的状态趋势。', input: z.object({ caseId: z.string(), limit: z.number().int().min(1).max(30).optional() }), execute: async (input) => loadCaseHistory(context, input.caseId, input.limit) }),
  ];
}
