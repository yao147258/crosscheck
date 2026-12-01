import type { Approvals, ArtifactStore } from '@crosscheck/core';
import type { ExistingClauseSummary, ExistingModuleSummary, ExistingModulesSummary } from '@crosscheck/requirements';

export interface SummaryLimits { clauseText: number; moduleBytes: number; totalBytes: number }
export const DEFAULT_SUMMARY_LIMITS: SummaryLimits = { clauseText: 200, moduleBytes: 32 * 1024, totalBytes: 128 * 1024 };

/** 以 UTF-8 字节数衡量摘要 JSON 体积，与发送给模型的文本体积一致。 */
const bytes = (value: unknown): number => Buffer.byteLength(JSON.stringify(value), 'utf8');

/** 构建已有模块摘要：已确认条款优先，单条正文与模块/全局体积均有上限。 */
export async function buildExistingModulesSummary(
  artifacts: ArtifactStore, approvals: Approvals, limits: SummaryLimits = DEFAULT_SUMMARY_LIMITS,
): Promise<ExistingModulesSummary> {
  const names = await artifacts.listModules('requirements');
  const summaries: ExistingModuleSummary[] = [];
  for (const module of names) {
    const clauses = await artifacts.loadClauses(module);
    // 每条条款只判定一次确认状态，再按“已确认优先”稳定排序。
    const records = clauses.map((clause): ExistingClauseSummary => ({
      id: clause.id,
      // 按字符（码点）截断，避免拆开代理对。
      text: [...clause.text].slice(0, limits.clauseText).join(''),
      source: clause.source,
      status: clause.status,
      approved: approvals.state('clause', clause.id, clause) === 'approved',
    }));
    const ordered = [...records.filter((record) => record.approved), ...records.filter((record) => !record.approved)];
    const kept: ExistingClauseSummary[] = [];
    for (const record of ordered) {
      // 逐条试算：加入该条后超限即停止，保证保留下来的子集本身不超上限。
      const candidate = { module, clauseCount: clauses.length, clauses: [...kept, record], truncated: true, omittedClauses: 0 };
      if (bytes(candidate) > limits.moduleBytes) break;
      kept.push(record);
    }
    summaries.push({
      module,
      clauseCount: clauses.length,
      clauses: kept,
      truncated: kept.length < clauses.length,
      omittedClauses: clauses.length - kept.length,
    });
  }

  const modules: ExistingModuleSummary[] = [];
  let omittedClauses = 0;
  let omittedModules = 0;
  for (const summary of summaries) {
    if (bytes({ modules: [...modules, summary] }) <= limits.totalBytes) {
      modules.push(summary);
      omittedClauses += summary.omittedClauses;
      continue;
    }
    // 全局超限时先退化为“仅保留模块名与计数”，仍放不下才整体省略并计入 omittedModules。
    const reduced = { ...summary, clauses: [], truncated: true, omittedClauses: summary.clauseCount };
    if (bytes({ modules: [...modules, reduced] }) <= limits.totalBytes) {
      modules.push(reduced);
      omittedClauses += reduced.omittedClauses;
      continue;
    }
    omittedClauses += summary.clauseCount;
    omittedModules++;
  }
  return {
    modules,
    truncated: modules.some((module) => module.truncated) || omittedModules > 0,
    omittedClauses,
    omittedModules,
  };
}
