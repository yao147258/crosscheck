import { defineTool, type AgentTool } from '@crosscheck/agent';
import { estimateTokens } from '@crosscheck/models';
import { loadCaseOverview, loadClauseRows, loadStatus, type ProjectStatus, type ReadonlyReviewContext } from '@crosscheck/tui';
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

/** 工具 JSON Schema 也占用窗口；压缩检查与输出上限估算共用该值。 */
export function estimateToolSchemaTokens(tools: readonly AgentTool[]): number {
  return estimateTokens([tools.map((item) => z.toJSONSchema(item.input, { io: 'input' }))]);
}

export function createChatTools(context: ChatToolContext): AgentTool[] {
  return [
    defineTool({ name: 'project_status', category: 'project', description: '查询项目当前阶段、画像/条款/用例确认情况、最新运行状态，并给出候选下一步命令。', input: z.object({}), execute: async () => loadProjectStatus(context) }),
    defineTool({ name: 'list_requirements', category: 'project', description: '列出需求条款及其确认状态；可按模块过滤。', input: z.object({ module: z.string().optional() }), execute: async (input) => loadRequirementsOverview(context, input.module) }),
    defineTool({ name: 'list_cases', category: 'project', description: '列出测试用例及其确认状态与覆盖条款；可按模块过滤。', input: z.object({ module: z.string().optional() }), execute: async (input) => loadCasesOverview(context, input.module) }),
  ];
}
