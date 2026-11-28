import {
  Approvals, ArtifactError, ArtifactStore, BudgetTracker, CheckpointStore,
  assertStoredProfileApproved, contentHash, coverage, loadCoveredClauses, mergeDrafts, partitionCases, selectPlannableClauses,
  type Profile,
} from '@crosscheck/core';
import { generateCases, PLAN_SYSTEM } from '@crosscheck/planner';
import { createUsageObservationScope } from '@crosscheck/models';
import type { CliArgs } from './args';
import { loadStageCheckpoint, stageCheckpointHooks } from './checkpoint';
import { createCommandUsageObserver, loadModelContext, resolveModels, withInterrupt, type CommandDependencies } from './context';

export async function planCommand(args: CliArgs, log: (s: string) => void, deps: CommandDependencies = {}, signal?: AbortSignal): Promise<number> {
  const usageObservationScope = deps.usageObservationScope ?? createUsageObservationScope();
  return withInterrupt(signal, async (sig) => {
    const module = args.modules![0]!;
    const artifacts = new ArtifactStore(args.project);
    const context = await loadModelContext(artifacts, deps);
    const { config, redactor } = context;
    const approvals = await Approvals.load(artifacts);
    sig.throwIfAborted();
    let profile: Profile;
    try {
      profile = await assertStoredProfileApproved(artifacts, approvals);
    } catch (error) {
      // ArtifactError 同时包含存储错误；只把 loadProfile 的缺失/结构校验诊断视为门禁。
      if (error instanceof ArtifactError && (error.message.startsWith('缺少必需系统画像：') || error.message.startsWith('系统画像不合法：'))) {
        log(error.message);
        return 2;
      }
      throw error;
    }
    sig.throwIfAborted();
    const clauses = await artifacts.loadClauses(module);
    sig.throwIfAborted();
    const ready = selectPlannableClauses(clauses, approvals).ready;
    if (ready.length === 0) { log(`模块 ${module} 没有已确认且 active 的条款`); return 2; }
    const cases = await artifacts.loadCases(module);
    const { approved } = partitionCases(cases, await loadCoveredClauses(artifacts, cases), approvals);
    sig.throwIfAborted();
    const models = resolveModels(config, 'planner', context.deps, (line) => log(redactor.text(line)));
    sig.throwIfAborted();
    const store = new CheckpointStore(artifacts);
    const stage = { store, id: `plan:${module}`, stage: 'plan', log, fingerprint: async () => ({
      config: contentHash(config), clauses: contentHash(ready), knownCases: contentHash(approved), profile: contentHash(profile),
      models: contentHash(models.map((c) => c.ref)), system: contentHash(PLAN_SYSTEM),
    }) };
    const resume = await loadStageCheckpoint(stage);
    const result = await generateCases({
      module, clauses: ready, approvals, profile, knownCases: approved, models,
      budget: resume ? BudgetTracker.resume(config.budget.perCase, resume.budgetSnapshot) : new BudgetTracker(config.budget.perCase),
      resumeMessages: resume?.messages, checkpoint: stageCheckpointHooks(stage),
      signal: sig, resilience: deps.resilience,
      usageObserver: createCommandUsageObserver(args.project, 'plan', 'planner', config.pricing, deps, log), usageObservationScope,
    }).catch((error: unknown) => { throw new Error(redactor.text(error instanceof Error ? error.message : '模型调用失败')); });
    sig.throwIfAborted();
    if (result.status !== 'done') { log(redactor.text(`用例生成未完成（${result.reason}）：${result.detail}；未修改用例文件`)); return 2; }
    const merged = mergeDrafts(approved, redactor.value(result.output));
    sig.throwIfAborted();
    await artifacts.saveCases(module, merged.items);
    sig.throwIfAborted();
    for (const dropped of merged.dropped) log(redactor.text(`丢弃草稿 ${dropped.id}：${dropped.reason}`));
    const cov = coverage(ready, merged.items);
    log(`模块 ${module}：保留已确认 ${merged.kept} 个，写入草稿 ${merged.added} 个；条款覆盖 ${cov.covered.length}/${ready.length}`);
    if (cov.uncovered.length) log(redactor.text(`未覆盖条款：${cov.uncovered.join(', ')}`));
    log(`请运行 crosscheck review cases --module ${module} 审核`);
    return 0;
  }, deps.usageObservationScope ? undefined : () => usageObservationScope.flush());
}
