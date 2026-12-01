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

  // 全局阶段先保证“全部模块名 + 计数”都能保留，再在剩余预算内尽量填充条款。
  // 若按顺序先塞完整摘要，靠前模块可能吃满预算，导致靠后模块名被无谓丢弃。
  const reduced = summaries.map((summary): ExistingModuleSummary => ({
    ...summary,
    clauses: [],
    truncated: summary.clauseCount > 0,
    omittedClauses: summary.clauseCount,
  }));

  if (bytes({ modules: reduced }) <= limits.totalBytes) {
    // 名称+计数整体放得下：从退化形式出发，按名称顺序逐模块尝试升级为完整摘要。
    const modules = reduced.map((entry) => ({ ...entry }));
    for (let index = 0; index < summaries.length; index++) {
      const candidate = modules.map((entry, i) => (i === index ? summaries[index]! : entry));
      if (bytes({ modules: candidate }) <= limits.totalBytes) modules[index] = summaries[index]!;
    }
    return {
      modules,
      truncated: modules.some((module) => module.truncated),
      omittedClauses: modules.reduce((total, module) => total + module.omittedClauses, 0),
      omittedModules: 0,
    };
  }

  // 名称列表本身超限：按名称顺序尽量保留退化条目，其余整体省略并计入 omittedModules。
  const modules: ExistingModuleSummary[] = [];
  let omittedClauses = 0;
  let omittedModules = 0;
  for (const entry of reduced) {
    if (bytes({ modules: [...modules, entry] }) <= limits.totalBytes) {
      modules.push(entry);
      omittedClauses += entry.omittedClauses;
      continue;
    }
    omittedClauses += entry.omittedClauses;
    omittedModules++;
  }
  return {
    modules,
    truncated: modules.some((module) => module.truncated) || omittedModules > 0,
    omittedClauses,
    omittedModules,
  };
}
