import { Approvals, ArtifactStore, BudgetTracker, CheckpointStore, clauseDuplicateKey, contentHash, mergeDrafts, partitionClauses } from '@crosscheck/core';
import { extractRequirements, extractSystem, type ModuleDrafts } from '@crosscheck/requirements';
import { createUsageObservationScope } from '@crosscheck/models';
import type { CliArgs } from './args';
import { loadStageCheckpoint, stageCheckpointHooks } from './checkpoint';
import { createCommandUsageObserver, loadModelContext, resolveModels, withInterrupt, type CommandDependencies } from './context';
import { createDiskDocLister, createProjectReader, expandRequirementDocs, ProjectHostError, walkProject } from '@crosscheck/discovery';
import { autoNotesDocsGuidance, expandAutoNotesDocs, readRequirementDocuments, resolveRequirementEntries } from './documents';
import { buildExistingModulesSummary } from './reqs-context';

export async function reqsCommand(args: CliArgs, log: (s: string) => void, deps: CommandDependencies = {}, signal?: AbortSignal): Promise<number> {
  const usageObservationScope = deps.usageObservationScope ?? createUsageObservationScope();
  return withInterrupt(signal, async (sig) => {
    const topic = args.topic;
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
    const existing = await buildExistingModulesSummary(artifacts, approvals);
    sig.throwIfAborted();
    if (existing.truncated) {
      log(`已有模块摘要过长，已省略 ${existing.omittedClauses} 条条款${existing.omittedModules ? `、${existing.omittedModules} 个模块` : ''}，本次提取未考虑这些内容`);
    }
    const existingForPrompt = existing.modules.length ? existing : undefined;
    const models = resolveModels(config, 'extractor', context.deps, (line) => log(redactor.text(line)));
    sig.throwIfAborted();
    const store = new CheckpointStore(artifacts);
    const system = extractSystem({ topic: topic !== undefined, existing: existingForPrompt !== undefined });
    const stage = { store, id: `reqs:${topic === undefined ? '全部' : contentHash(topic)}`, stage: 'extract', log, fingerprint: async () => ({
      config: contentHash(config), documents: contentHash(documents), topic: contentHash(topic ?? ''),
      existing: contentHash(existingForPrompt ?? null),
      models: contentHash(models.map((c) => c.ref)), system: contentHash(system),
    }) };
    const attempt = async () => {
      const resume = await loadStageCheckpoint(stage);
      return extractRequirements({
        topic, documents, existing: existingForPrompt, models,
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
      const decision = await deps.failurePrompt({ title: `条款提炼（${topic === undefined ? '全部模块' : `主题 ${topic}`}）`, reason: result.reason, detail: redactor.text(result.detail) });
      if (decision !== 'retry') break;
      result = await attempt();
    }
    sig.throwIfAborted();
    if (result.status !== 'done') { log(redactor.text(`提炼未完成（${result.reason}）：${result.detail}；未修改条款文件`)); return 2; }

    const output: ModuleDrafts = {
      ...result.output,
      modules: result.output.modules.map((entry) => ({ module: entry.module, clauses: redactor.value(entry.clauses) })),
    };
    if (output.modules.length === 0) { log('未提取到相关条款，未修改条款文件'); return 0; }

    // 同一来源出现在多个模块时提请人工复核，不阻断写入。
    const seenSources = new Map<string, string>();
    const duplicates: string[] = [];
    for (const entry of output.modules) {
      for (const clause of entry.clauses) {
        const key = JSON.stringify([clause.source.file, clause.source.line, clause.source.excerpt]);
        const prior = seenSources.get(key);
        if (prior !== undefined) duplicates.push(`${clause.id}（与 ${prior} 来源相同）`);
        else seenSources.set(key, clause.id);
      }
    }
    if (duplicates.length) log(redactor.text(`以下条款在多个模块重复出现，请人工复核：${duplicates.join('、')}`));

    const before = await artifacts.listModules('requirements');
    const written = new Set<string>();
    try {
      for (const entry of output.modules) {
        const current = await artifacts.loadClauses(entry.module);
        const { approved } = partitionClauses(current, approvals);
        const merged = mergeDrafts(approved, entry.clauses, clauseDuplicateKey);
        sig.throwIfAborted();
        await artifacts.saveClauses(entry.module, merged.items);
        sig.throwIfAborted();
        written.add(entry.module);
        for (const dropped of merged.dropped) log(redactor.text(`模块 ${entry.module} 丢弃草稿 ${dropped.id}：${dropped.reason}`));
        log(`模块 ${entry.module}：保留已确认 ${merged.kept} 条，写入草稿 ${merged.added} 条`);
      }
    } catch (error) {
      log(`写入中断；已写入模块：${[...written].join('、') || '无'}；已完成写入的文件保留`);
      throw error;
    }
    for (const name of before) if (!written.has(name)) log(`模块 ${name} 未出现在本次提取中，已保留`);
    for (const name of output.suggestedRetire ?? []) {
      if (before.includes(name) && !written.has(name)) log(`模型建议停用模块 ${name}，未自动删除，请人工审核`);
      else if (!before.includes(name)) log(`模型建议停用未知模块 ${name}，已忽略`);
    }
    log('请运行 /review clauses 审核');
    return 0;
  }, deps.usageObservationScope ? undefined : () => usageObservationScope.flush());
}
