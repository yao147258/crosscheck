import {
  Approvals, ArtifactError, ArtifactStore, BudgetTracker, CheckpointStore, isModuleName,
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
    const available = await artifacts.listModules('requirements');
    const requested = args.modules?.[0];
    if (requested !== undefined && !available.includes(requested)) {
      log(`模块不存在：${requested}${available.length ? `；可选模块：${available.join('、')}` : '；当前没有模块'}`);
      return 2;
    }
    const targets = requested === undefined ? available : [requested];
    const all = requested === undefined;
    // 模型按需解析并在模块间共享：没有可规划条款时不触碰 provider 工厂。
    let cachedModels: ReturnType<typeof resolveModels> | undefined;
    const getModels = () => cachedModels ??= resolveModels(config, 'planner', context.deps, (line) => log(redactor.text(line)));
    const store = new CheckpointStore(artifacts);
    const usageObserver = createCommandUsageObserver(args.project, 'plan', 'planner', config.pricing, deps, log);
    let planned = false;
    let skipped = false;

    const planOne = async (module: string): Promise<'ok' | 'skip' | 'abort'> => {
      sig.throwIfAborted();
      // 条款/用例 ID 以模块名为前缀，连字符是 ID 分隔符，含连字符的模块不能参与规划。
      if (!isModuleName(module)) { log(`模块 ${module} 含连字符，不能作为条款/用例 ID 前缀，跳过`); return 'ok'; }
      const clauses = await artifacts.loadClauses(module);
      sig.throwIfAborted();
      const ready = selectPlannableClauses(clauses, approvals).ready;
      if (ready.length === 0) { log(`模块 ${module} 没有已确认且 active 的条款，跳过`); return 'ok'; }
      planned = true;
      const cases = await artifacts.loadCases(module);
      const { approved } = partitionCases(cases, await loadCoveredClauses(artifacts, cases), approvals);
      sig.throwIfAborted();
      const models = getModels();
      const stage = { store, id: `plan:${module}`, stage: 'plan', log, fingerprint: async () => ({
        config: contentHash(config), clauses: contentHash(ready), knownCases: contentHash(approved), profile: contentHash(profile),
        models: contentHash(models.map((c) => c.ref)), system: contentHash(PLAN_SYSTEM),
      }) };
      const attempt = async () => {
        const resume = await loadStageCheckpoint(stage);
        return generateCases({
          module, clauses: ready, approvals, profile, knownCases: approved, models,
          budget: resume ? BudgetTracker.resume(config.budget.perCase, resume.budgetSnapshot) : new BudgetTracker(config.budget.perCase),
          resumeMessages: resume?.messages, checkpoint: stageCheckpointHooks(stage),
          signal: sig, resilience: deps.resilience,
          usageObserver, usageObservationScope,
        }).catch((error: unknown) => { throw new Error(redactor.text(error instanceof Error ? error.message : '模型调用失败')); });
      };
      let result = await attempt();
      // 失败询问宿主：全部模块模式可跳过当前模块继续；单模块模式 skip 与 abort 都结束命令。
      while (result.status !== 'done' && result.reason !== 'interrupted' && !sig.aborted && deps.failurePrompt) {
        // 失败详情可能回显上游错误正文，交给宿主前先按已知密钥脱敏。
        const decision = await deps.failurePrompt({
          title: `用例规划（模块 ${module}）`, reason: result.reason, detail: redactor.text(result.detail), allowSkip: all,
        });
        if (decision === 'abort') return 'abort';
        if (decision === 'skip') { if (all) return 'skip'; break; }
        result = await attempt();
      }
      sig.throwIfAborted();
      if (result.status !== 'done') {
        log(redactor.text(`模块 ${module}：规划未完成（${result.reason}）：${result.detail}；未修改用例文件`));
        return 'abort';
      }
      const merged = mergeDrafts(approved, redactor.value(result.output));
      sig.throwIfAborted();
      await artifacts.saveCases(module, merged.items);
      sig.throwIfAborted();
      for (const dropped of merged.dropped) log(redactor.text(`丢弃草稿 ${dropped.id}：${dropped.reason}`));
      const cov = coverage(ready, merged.items);
      log(`模块 ${module}：保留已确认 ${merged.kept} 个，写入草稿 ${merged.added} 个；条款覆盖 ${cov.covered.length}/${ready.length}`);
      if (cov.uncovered.length) log(redactor.text(`未覆盖条款：${cov.uncovered.join(', ')}`));
      log(`请运行 /review cases ${module} 审核`);
      return 'ok';
    };

    for (const module of targets) {
      const outcome = await planOne(module);
      if (outcome === 'abort') return 2;
      if (outcome === 'skip') { skipped = true; log(`模块 ${module} 已跳过`); }
    }
    if (!planned) { log('没有可规划用例的模块'); return 2; }
    return skipped ? 2 : 0;
  }, deps.usageObservationScope ? undefined : () => usageObservationScope.flush());
}
