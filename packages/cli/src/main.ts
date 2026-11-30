import { ArtifactStore, GateError, UserModelConfigError } from '@crosscheck/core';
import { HELP, parseArgs, type CliArgs } from './args';
import { InterruptedError, type CommandDependencies } from './context';
import { initCommand } from './init';
import { impactCommand } from './impact';
import { profileCommand } from './profile';
import { planCommand } from './plan';
import { reqsCommand } from './reqs';
import { reviewCommand } from './review';
import { runCommand } from './run';
import { writeReport } from './report';
import { sessionCommand } from './session';
export { parseArgs } from './args';

export async function cliMain(argv: string[], options: { log?: (s: string) => void; dependencies?: CommandDependencies; signal?: AbortSignal; onCancelled?: () => void; onFixedDiagnostic?: (line: string) => void } = {}): Promise<number> {
  const log = options.log ?? console.log;
  let args: CliArgs;
  try { args = parseArgs(argv); } catch (error) { log(error instanceof Error ? error.message : '参数错误'); return 2; }
  if (args.command === 'help') { log(HELP); return 0; }
  const deps = options.dependencies ?? {};
  try {
    switch (args.command) {
      case 'impact': return await impactCommand(args, log, options.signal, options.onCancelled);
      case 'session': return await sessionCommand(args, log, deps, options.signal);
      case 'run': return await runCommand(args, log, deps, options.signal, options.onCancelled);
      case 'report': await writeReport(new ArtifactStore(args.project), args.runId!, args.open, log); return 0;
      case 'profile': return await profileCommand(args, log, deps, options.signal);
      case 'init': return await initCommand(args, log, deps, options.signal);
      case 'reqs': return await reqsCommand(args, log, deps, options.signal);
      case 'plan': return await planCommand(args, log, deps, options.signal);
      case 'review': return await reviewCommand(args, log, deps, options.signal);
    }
  } catch (error) {
    const fixedDiagnostic = (line: string) => { log(line); options.onFixedDiagnostic?.(line); };
    if (error instanceof InterruptedError) options.onCancelled?.();
    if (args.command === 'run' || args.command === 'report') { fixedDiagnostic('宿主存储、证据校验或报告操作失败'); return 3; }
    if (error instanceof InterruptedError) { fixedDiagnostic('执行被中断；已完整写入的文件保留'); return 2; }
    if (error instanceof GateError) { log(error.message); return 2; }
    if (error instanceof UserModelConfigError) { fixedDiagnostic(`宿主错误：${error.diagnostic}`); return 3; }
    log(`宿主错误：${error instanceof Error ? error.message : String(error)}`);
    return 3;
  }
}

/** 独立命令白名单：仅无头子集；init/profile/reqs/plan/review 一律经交互会话使用。 */
const BINARY_COMMANDS = new Set(['run', 'report', 'impact']);

export async function binaryMain(argv: string[], options: Parameters<typeof cliMain>[1] = {}): Promise<number> {
  const log = options.log ?? console.log;
  try {
    const command = parseArgs(argv).command;
    if (command !== 'session' && command !== 'help' && !BINARY_COMMANDS.has(command)) {
      log(`${command} 仅在交互会话中可用：运行 crosscheck 进入会话后使用 /${command}`);
      return 2;
    }
  } catch { /* 参数错误交给 cliMain 统一报告。 */ }
  return cliMain(argv, options);
}
