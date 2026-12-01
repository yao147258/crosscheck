import { ArtifactStore, loadUserModelConfigSnapshot, resolveReviewer } from '@crosscheck/core';
import { createEditorHost, createOpener, runReview, type RunReviewOptions } from '@crosscheck/tui';
import type { CliArgs } from './args';
import { createSessionTextNormalizer, withInterrupt, type CommandDependencies } from './context';

export interface ReviewDependencies {
  isTTY?: boolean;
  userInfo?: () => { username: string };
  runReview?: (options: RunReviewOptions) => Promise<number>;
}

export async function reviewCommand(args: CliArgs, log: (s: string) => void, deps: CommandDependencies = {}, signal?: AbortSignal): Promise<number> {
  if (!(deps.review?.isTTY ?? Boolean(process.stdin.isTTY && process.stdout.isTTY))) {
    log('review 需要交互式终端（stdin 与 stdout 都必须是 TTY）');
    return 2;
  }
  return withInterrupt(signal, async (sig) => {
    const env = deps.env ?? process.env;
    let reviewer: string;
    try { reviewer = resolveReviewer(env, deps.review?.userInfo); }
    catch (error) { log(error instanceof Error ? error.message : String(error)); return 2; }
    const artifacts = new ArtifactStore(args.project);
    // clauses/cases 视图按模块位置参数精确筛选：模块不存在时在打开界面前拒绝并列出可选模块。
    if (args.view === 'clauses' || args.view === 'cases') {
      const kind = args.view === 'clauses' ? 'requirements' : 'cases';
      const available = await artifacts.listModules(kind);
      const module = args.modules?.[0];
      if (module !== undefined && !available.includes(module)) {
        log(`模块不存在：${module}${available.length ? `；可选模块：${available.join('、')}` : '；当前没有模块'}`);
        return 2;
      }
    }
    sig.throwIfAborted();
    const { apiKeys } = await loadUserModelConfigSnapshot(deps.userConfigHome);
    sig.throwIfAborted();
    const code = await (deps.review?.runReview ?? runReview)({
      artifacts, reviewer, editor: createEditorHost(artifacts, env), open: createOpener(),
      normalizeError: createSessionTextNormalizer(apiKeys),
      view: args.view, module: args.modules?.[0], runId: args.runId, only: args.only, signal: sig,
    });
    sig.throwIfAborted();
    return code;
  });
}
