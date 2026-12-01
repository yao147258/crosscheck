import { Approvals, ArtifactStore, BudgetTracker, CheckpointStore, clauseDuplicateKey, contentHash, mergeDrafts, partitionClauses } from '@crosscheck/core';
import { BASE_SYSTEM, extractRequirements, KNOWN_SYSTEM } from '@crosscheck/requirements';
import { createUsageObservationScope } from '@crosscheck/models';
import type { CliArgs } from './args';
import { loadStageCheckpoint, stageCheckpointHooks } from './checkpoint';
import { createCommandUsageObserver, loadModelContext, resolveModels, withInterrupt, type CommandDependencies } from './context';
import { createDiskDocLister, createProjectReader, expandRequirementDocs, ProjectHostError, walkProject } from '@crosscheck/discovery';
import { autoNotesDocsGuidance, expandAutoNotesDocs, readRequirementDocuments, resolveRequirementEntries } from './documents';

export async function reqsCommand(args: CliArgs, log: (s: string) => void, deps: CommandDependencies = {}, signal?: AbortSignal): Promise<number> {
  const usageObservationScope = deps.usageObservationScope ?? createUsageObservationScope();
  return withInterrupt(signal, async (sig) => {
    const module = args.modules![0]!;
    const artifacts = new ArtifactStore(args.project);
    const context = await loadModelContext(artifacts, deps);
    const { config, redactor } = context;
    sig.throwIfAborted();
    const resolved = await resolveRequirementEntries(artifacts, config.requirementsDocs);
    sig.throwIfAborted();
    if (!resolved.ok) { log(resolved.message); return 2; }
    let files: string[];
    try {
      if (resolved.from === 'auto-notes') {
        const previous = new Set(resolved.allowed);
        const registered = new Set<string>();
        const walk = await walkProject(args.project, { signal: sig, onRegisteredPath: (file) => { if (previous.has(file)) registered.add(file); } });
        if (walk.diagnostics.length) throw new Error('项目扫描不完整');
        files = await expandAutoNotesDocs(args.project, resolved.entries, registered, sig);
        if (files.length !== previous.size) throw new Error('需求文档目录内容已变化');
      } else {
        files = await expandRequirementDocs(resolved.entries, createDiskDocLister(createProjectReader(args.project), (line) => log(redactor.text(line))), sig);
      }
    } catch (error) {
      sig.throwIfAborted();
      // 宿主类读取故障不按输入问题降级，交由顶层按宿主错误退出 3。
      if (error instanceof ProjectHostError) throw error;
      const message = error instanceof Error ? error.message : '需求文档展开失败';
      log(redactor.text(resolved.from === 'auto-notes' ? autoNotesDocsGuidance(message) : message));
      return 2;
    }
    log(`需求文档来源：${resolved.from === 'config' ? 'config.yaml' : '已确认笔记'}，共 ${files.length} 个文件`);
    let documents: Awaited<ReturnType<typeof readRequirementDocuments>>;
    try { documents = await readRequirementDocuments(args.project, files, sig); }
    catch (error) {
      if (resolved.from !== 'auto-notes') throw error;
      sig.throwIfAborted();
      log(redactor.text(autoNotesDocsGuidance(error instanceof Error ? error.message : '文档无法读取')));
      return 2;
    }
    const approvals = await Approvals.load(artifacts);
    const { approved } = partitionClauses(await artifacts.loadClauses(module), approvals);
    sig.throwIfAborted();
    const models = resolveModels(config, 'extractor', context.deps, (line) => log(redactor.text(line)));
    sig.throwIfAborted();
    const store = new CheckpointStore(artifacts);
    const system = approved.length ? `${BASE_SYSTEM}${KNOWN_SYSTEM}` : BASE_SYSTEM;
    const stage = { store, id: `reqs:${module}`, stage: 'extract', log, fingerprint: async () => ({
      config: contentHash(config), documents: contentHash(documents), known: contentHash(approved),
      models: contentHash(models.map((c) => c.ref)), system: contentHash(system),
    }) };
    const attempt = async () => {
      const resume = await loadStageCheckpoint(stage);
      return extractRequirements({
        module, documents, known: approved, models,
        budget: resume ? BudgetTracker.resume(config.budget.perCase, resume.budgetSnapshot) : new BudgetTracker(config.budget.perCase),
        resumeMessages: resume?.messages, checkpoint: stageCheckpointHooks(stage),
        signal: sig, resilience: deps.resilience,
        usageObserver: createCommandUsageObserver(args.project, 'reqs', 'extractor', config.pricing, deps, log), usageObservationScope,
      }).catch((error: unknown) => { throw new Error(redactor.text(error instanceof Error ? error.message : '模型调用失败')); });
    };
    let result = await attempt();
    // 失败询问宿主（单任务无跳过语义，skip 与 abort 都结束重试）；重试经检查点从失败轮次恢复。
    while (result.status !== 'done' && result.reason !== 'interrupted' && !sig.aborted && deps.failurePrompt) {
      // 失败详情可能回显上游错误正文，交给宿主前先按已知密钥脱敏。
      const decision = await deps.failurePrompt({ title: `条款提炼（模块 ${module}）`, reason: result.reason, detail: redactor.text(result.detail) });
      if (decision !== 'retry') break;
      result = await attempt();
    }
    sig.throwIfAborted();
    if (result.status !== 'done') { log(redactor.text(`提炼未完成（${result.reason}）：${result.detail}；未修改条款文件`)); return 2; }
    const merged = mergeDrafts(approved, redactor.value(result.output), clauseDuplicateKey);
    sig.throwIfAborted();
    await artifacts.saveClauses(module, merged.items);
    sig.throwIfAborted();
    for (const dropped of merged.dropped) log(redactor.text(`丢弃草稿 ${dropped.id}：${dropped.reason}`));
    log(`模块 ${module}：保留已确认 ${merged.kept} 条，写入草稿 ${merged.added} 条；请运行 crosscheck review clauses --module ${module} 审核`);
    return 0;
  }, deps.usageObservationScope ? undefined : () => usageObservationScope.flush());
}
