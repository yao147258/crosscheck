import { Approvals, ArtifactStore, BudgetTracker, loadUserModelConfig, loadUserModelConfigSnapshot, resolveReviewer, UserModelConfigError, type ProfileFile, type UserEnvironmentInput, type UserModelConfig, type UserModelConfigSnapshot } from '@crosscheck/core';
import { atGenerateBoundary, builtinFactories, callWithFallback, createUsageObservationScope, estimateTokens, outputTokenLimitForEstimate, parseModelRef, readUsage, reportProgress, waitForRetry, withProgress, type ModelCandidate, type TokenUsage } from '@crosscheck/models';
import { randomUUID } from 'node:crypto';
import { createEditorHost, createOpener, escapeTerminalLine, isSessionCancellation, loadHomeSummary, loadStatus, ReviewSession, runSession, type ChatMessage, type RegisterSessionSettle, type SessionPersistence, type SessionProgress, type SlashCommandResult } from '@crosscheck/tui';
import { createEvidenceRedactor } from '@crosscheck/tools';
import { APICallError, generateText, type ModelMessage } from 'ai';
import { appendFile, mkdir, realpath } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { parseArgs, type CliArgs } from './args';
import { compactContext, needsCompaction } from './chat-compaction';
import { buildChatMessages, estimateChatInput, FIXED_CHAT_SYSTEM, wrapSnapshot, type ContextTurn } from './chat-context';
import { CHAT_MAX_STEPS, redactStrings, runChatLoop } from './chat-loop';
import { createChatTools, estimateToolSchemaTokens } from './chat-tools';
import { createCommandUsageObserver, createSessionTextNormalizer, loadModelContext, resolveModels, withInterrupt, withSessionUsageContext, type CommandDependencies } from './context';
import { formatUsageReport, formatUsageTotal } from './session-usage';
import { moduleSelectionError } from './module-selection';
import { cliMain } from './main';
import cliPackage from '../package.json';
import { SessionStore, SessionStoreError, type SessionSnapshot } from './session-store';

export async function loadSessionInfo(home?: string) {
  try {
    const { models } = await loadUserModelConfig(home);
    return { version: cliPackage.version, configFile: '~/.crosscheck/config.yaml', models: { extractor: models.extractor, planner: models.planner, executor: models.executor, reviewer: models.reviewer } };
  } catch {
    return { version: cliPackage.version, models: undefined };
  }
}

export function tokenizeCommand(text: string): string[] {
  const tokens: string[] = [];
  let token = '', quote = '', started = false;
  for (const char of text) {
    if (quote) { if (char === quote) quote = ''; else token += char; }
    else if (char === '"' || char === "'") { quote = char; started = true; }
    else if (/\s/.test(char)) { if (started) { tokens.push(token); token = ''; started = false; } }
    else { token += char; started = true; }
  }
  if (quote) throw new Error('引号未闭合');
  if (started) tokens.push(token);
  return tokens;
}

// 会话斜杠命令清单，供输入框 Tab 补全提示使用；顺序即补全列表顺序。
export const sessionSlashCommands = [
  { name: 'init', description: '扫描项目，自动确认笔记并生成画像，仅把需人工确认的画像交给审核' },
  { name: 'profile', description: '单独重新生成画像草稿（需已确认笔记）' },
  { name: 'reqs', description: '按主题提取需求条款草稿；不带参数或“全部”自动划分模块' },
  { name: 'plan', description: '生成用例草稿；不带模块或“全部”处理全部模块' },
  { name: 'review', description: '交互审核笔记、画像、条款、用例与结果' },
  { name: 'run', description: '执行已确认用例；可指定一个或多个模块' },
  { name: 'report', description: '离线重建运行报告' },
  { name: 'impact', description: '只读分析当前磁盘相对 Git 基线的影响' },
  { name: 'btw', description: '旁支提问：基于当前对话回答且不进入历史，执行中也可用' },
  { name: 'status', description: '查看项目阶段、待审核任务与最近测试' },
  { name: 'usage', description: '查看启动项目或指定会话的模型用量' },
  { name: 'sessions', description: '列出启动项目的历史会话' },
  { name: 'resume', description: '恢复历史会话，无参数时交互选择' },
  { name: 'help', description: '显示命令帮助' },
  { name: 'clear', description: '清空对话历史并开始新会话' },
  { name: 'exit', description: '退出会话' },
];

type SessionState = { currentId: string; project: string; revision?: number; readonly?: boolean;
  /** 宿主持有的有效模型上下文：压缩摘要与按开始修订号标记的消息对。 */
  context: { summary?: string; turns: ContextTurn[] };
  /** 旁支问答历史：仅内存保留最近若干轮，供后续 /btw 引用；不进入主上下文与会话存档。 */
  btwHistory?: BtwExchange[];
  /** 最近一次成功登记的 chat begin 修订号，commitChat 用它给消息对打标。 */
  lastChatBegin?: number;
  /** 挂起压缩：本轮压缩已成功但尚未持久化，等 finish 成功追加 end 记录后由宿主提交。 */
  pendingCompaction?: { coversTo: number; summary: string } };

/** 会话时间按 UTC+8 固定偏移显示为 `YYYY-MM-DD HH:mm`；无效或缺失返回“时间未知”。 */
export function formatSessionTime(iso: string | null | undefined): string {
  if (iso === undefined || iso === null) return '时间未知';
  const time = new Date(iso).getTime();
  if (!Number.isFinite(time)) return '时间未知';
  // 不依赖本机时区：在时间戳上加 8 小时后按 UTC 分量取值，得到字面 UTC+8 时间。
  const shifted = new Date(time + 8 * 60 * 60 * 1000);
  const pad = (value: number) => String(value).padStart(2, '0');
  return `${shifted.getUTCFullYear()}-${pad(shifted.getUTCMonth() + 1)}-${pad(shifted.getUTCDate())} ${pad(shifted.getUTCHours())}:${pad(shifted.getUTCMinutes())}`;
}

function restoredMessages(snapshot: SessionSnapshot): ChatMessage[] {
  const messages: ChatMessage[] = [];
  const unfinished = new Set(snapshot.unfinishedBegins);
  for (const entry of snapshot.entries) {
    if (entry.kind === 'begin') {
      messages.push({ role: 'user', content: entry.input });
      if (unfinished.has(entry.revision)) messages.push({ role: 'assistant', content: '操作未完成（未重放）' });
      // 压缩记录只影响有效上下文，不在界面历史中呈现。
    } else if (entry.kind === 'end') messages.push({ role: 'assistant', content: entry.output });
  }
  if (snapshot.diagnostics.length) {
    messages.push({ role: 'assistant', content: `${snapshot.readonly ? '会话记录损坏，只读' : '会话诊断'}：${snapshot.diagnostics.join('；')}` });
  }
  return messages;
}

type ChatConfigSnapshots = WeakMap<AbortSignal, UserModelConfigSnapshot>;

function createPersistence(state: SessionState, store: SessionStore, deps: CommandDependencies, chatConfigs: ChatConfigSnapshots): SessionPersistence {
  return {
    get isReadonly() { return state.readonly === true; },
    async begin(operation, text, signal, warn) {
      if (state.readonly) throw new Error('当前会话只读，请使用 /usage、/sessions、/resume、/clear 或 /exit');
      const { currentId, revision = 0 } = state;
      const snapshot = await loadUserModelConfigSnapshot(deps.userConfigHome);
      // 归档和模型调用共用本轮配置，读取失败也不在同一轮重读。
      if (operation === 'chat') chatConfigs.set(signal, snapshot);
      const normalize = createSessionTextNormalizer(snapshot.apiKeys);
      const input = normalize(text);
      const normalizeError = (error: unknown): string => {
        // 仅识别宿主定义的错误来源，不用消息文本猜测诊断是否可信。
        if (error instanceof UserModelConfigError) return error.diagnostic;
        return normalize(error instanceof Error ? error.message : String(error));
      };
      const normalizeStoreError = (error: unknown): string => {
        if (error instanceof SessionStoreError && error.code === 'conflict') return '会话版本冲突，请重新加载';
        return normalize(error instanceof Error ? error.message : String(error));
      };
      signal.throwIfAborted();
      // 每轮读取四项统计作为程序快照；读取失败即本轮不开始（begin 尚未落盘）。
      let homeSnapshot: string | undefined;
      if (operation === 'chat') {
        const artifacts = new ArtifactStore(state.project);
        const summary = await loadHomeSummary({ artifacts, approvals: await Approvals.load(artifacts) });
        signal.throwIfAborted();
        homeSnapshot = JSON.stringify(summary);
      }
      const started = await store.append(currentId, revision,
        { kind: 'begin', operation, input, ...(homeSnapshot === undefined ? {} : { snapshot: homeSnapshot }) }, warn)
        .catch(error => { throw new Error(normalizeStoreError(error)); });
      state.revision = started.revision;
      if (operation === 'chat') state.lastChatBegin = started.revision;
      return { input, ...(homeSnapshot === undefined ? {} : { snapshot: homeSnapshot }), normalize, normalizeError, normalizeStoreError, finish: async (result) => {
        // 挂起压缩在 finish 时序内一次性消费：end 写入失败时不提交压缩，避免陈旧挂起跨轮误提交。
        const pending = state.pendingCompaction;
        state.pendingCompaction = undefined;
        const ended = await store.append(currentId, started.revision, { kind: 'end', begin: started.revision, ...result }, warn);
        state.revision = ended.revision;
        if (pending) {
          try {
            // 无论本轮成败都提交挂起压缩：压缩是上下文级维护，调用已付费，摘要内容与轮次成败无关。
            // canFollow 要求 compact 跟在成功 end 之后；error/cancelled 轮的提交会失败并走下方告警路径。
            const compacted = await store.append(currentId, ended.revision, { kind: 'compact', coversTo: pending.coversTo, summary: pending.summary }, warn);
            state.revision = compacted.revision;
            state.context = { summary: pending.summary, turns: state.context.turns.filter(turn => turn.begin > pending.coversTo) };
          } catch (error) {
            // 提交失败（如并发冲突）时告警并保持内存上下文不变：记忆与存档短暂漂移，
            // 下一轮请求按未压缩上下文发送（自身窗口守卫兜底），靠 /resume 重放存档自愈。
            warn?.(`压缩记录保存失败，本次上下文切换未持久化：${normalizeStoreError(error)}`);
          }
        }
      } };
    },
  };
}
const sessionUuid = /^(?:[\da-f]{8}-[\da-f]{4}-[1-8][\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)$/i;
const modelCommands = new Set(['init', 'profile', 'reqs', 'plan', 'run']);
const projectCommands = new Set([...modelCommands, 'report', 'impact']);

function sessionUsage(session: SessionState, deps: CommandDependencies) {
  // 未落盘的缺口无法从账本重建；在本进程内按启动项目和会话保留提示。
  const missing = new Set<string>();
  const projectPath = (project: string) => realpath(project).catch(() => path.resolve(project));
  return {
    markMissing: async (project: string, sessionId: string) => {
      if (project === session.project || await projectPath(project) === await projectPath(session.project)) missing.add(sessionId);
    },
    read: async (sessionId?: string) => {
      const report = await readUsage({ project: session.project, home: deps.userConfigHome, sessionId });
      if (sessionId === undefined ? missing.size > 0 : missing.has(sessionId)) {
        report.incomplete = true;
        report.diagnostics.push('存在未落盘的用量记录，无法计入已知部分');
      }
      return report;
    },
  };
}

export function createSlashDispatcher(deps: CommandDependencies, session?: SessionState) {
  return createDispatcher(deps, session, session && sessionUsage(session, deps));
}

export function createDispatcher(deps: CommandDependencies, session?: SessionState, usage?: ReturnType<typeof sessionUsage>, store = session && new SessionStore(session.project, deps.userConfigHome),
  ask?: { current: ((request: { candidates: string[] }) => Promise<UserEnvironmentInput[] | undefined>) | undefined },
  failure?: { current: ((info: { title: string; reason: string; detail: string; allowSkip: boolean }) => Promise<'retry' | 'skip' | 'abort'>) | undefined }) {
  // 命令日志与模型/工具执行提示都实时推给会话界面，最终输出仍随结果返回。
  return (tokens: string[], signal: AbortSignal, onProgress?: SessionProgress, registerSettle?: RegisterSessionSettle): Promise<SlashCommandResult> =>
    withProgress(onProgress, () => dispatch(tokens, signal, onProgress, registerSettle));
  async function dispatch(tokens: string[], signal: AbortSignal, onProgress?: SessionProgress, registerSettle?: RegisterSessionSettle): Promise<SlashCommandResult> {
    if (!tokens.length || !tokens[0]) return { kind: 'log', code: 2, lines: ['斜杠命令不能为空'] };
    if (tokens[0] === 'exit') return tokens.length === 1 ? { kind: 'exit' } : { kind: 'log', code: 2, lines: ['exit 不接受参数'] };
    if (tokens[0] === 'clear') return tokens.length === 1 ? { kind: 'clear' } : { kind: 'log', code: 2, lines: ['clear 不接受参数'] };
    if (tokens[0] === 'sessions' || tokens[0] === 'resume') {
      const resume = tokens[0] === 'resume';
      const id = tokens[1];
      if (tokens.length > (resume ? 2 : 1) || (id !== undefined && !/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(id))) {
        return { kind: 'log', code: 2, lines: [resume ? '用法：/resume <UUID>' : '用法：/sessions'] };
      }
      if (!session || !store) return { kind: 'log', code: 2, lines: ['历史会话仅在交互会话中可用'] };
      signal.throwIfAborted();
      if (id !== undefined) {
        const snapshot = await store.load(id);
        signal.throwIfAborted();
        if (!snapshot) return { kind: 'log', code: 3, lines: ['未找到该会话，请使用 /sessions 查看可用 ID'] };
        if (snapshot.revision === 0) return { kind: 'log', code: 3, lines: ['无法恢复：会话没有有效记录', ...snapshot.diagnostics] };
        return { kind: 'resume', messages: restoredMessages(snapshot), activate: () => {
          Object.assign(session, { currentId: snapshot.id, revision: snapshot.revision, readonly: snapshot.readonly,
            context: { summary: snapshot.effective.summary ?? undefined, turns: snapshot.effective.turns }, btwHistory: [], lastChatBegin: undefined, pendingCompaction: undefined });
        } };
      }
      const items = await store.list();
      signal.throwIfAborted();
      if (!items.length) return { kind: 'log', code: 0, lines: ['暂无历史会话'] };
      // 会话标题优先于首条输入预览；标题是提炼的短句，预览是原始输入截断。
      const displayText = (item: (typeof items)[number]) => item.title ?? item.preview;
      // 无参数 /resume 交给界面交互选择：候选按更新时间排序，不可恢复项标记 disabled 供界面跳过。
      if (resume) return { kind: 'picker', title: '选择要恢复的会话（↑/↓ 选择，Enter 恢复，Esc 取消）', items: items.map(item => ({
        id: item.id,
        // 完整 UUID 置于末尾，便于直接用于 /resume <UUID> 与 /usage --session <UUID>。
        label: `${formatSessionTime(item.updatedAt)}${displayText(item) ? ` ${displayText(item)}` : ''} ${item.id}`,
        badge: [item.id === session.currentId ? '当前' : undefined, item.readonly ? '只读' : undefined,
          item.diagnostics.length ? `诊断：${item.diagnostics.join('；')}` : undefined].filter(Boolean).join('，') || undefined,
        current: item.id === session.currentId,
        disabled: item.revision === 0,
      })) };
      const lines = ['启动项目的历史会话：'];
      for (const item of items) lines.push(`${item.id} ${formatSessionTime(item.updatedAt)}${item.diagnostics.length ? `（${item.readonly ? '只读' : '诊断'}：${item.diagnostics.join('；')}）` : ''}${displayText(item) ? ` ${displayText(item)}` : ''}`);
      return { kind: 'log', code: 0, lines };
    }
    if (tokens[0] === 'usage') {
      if (!session || !usage) return { kind: 'log', code: 2, lines: ['用量查询仅在交互会话中可用'] };
      const [ , flag, id ] = tokens;
      if (tokens.length > 1 && (flag !== '--session' || tokens.length > 3 || (tokens.length === 3 && !sessionUuid.test(id ?? '')))) {
        return { kind: 'log', code: 2, lines: ['用法：/usage [--session [UUID]]'] };
      }
      const sessionId = flag === '--session' ? (id?.toLowerCase() ?? session.currentId) : undefined;
      signal.throwIfAborted();
      const report = await usage.read(sessionId);
      signal.throwIfAborted();
      return { kind: 'log', code: 0, ...formatUsageReport(session.project, sessionId, report) };
    }
    if (tokens[0] === 'status') {
      if (tokens.length !== 1 && !(tokens.length === 3 && tokens[1] === '--project' && tokens[2] && !tokens[2].startsWith('--'))) {
        return { kind: 'log', code: 2, lines: ['用法：/status [--project <目录>]'] };
      }
      try {
        signal.throwIfAborted();
        const artifacts = new ArtifactStore(tokens[2] ?? session?.project ?? process.cwd());
        const status = await loadStatus({ artifacts, approvals: await Approvals.load(artifacts) });
        signal.throwIfAborted();
        const stages = { profile: '画像准备与审核', clauses: '需求条款准备与审核', cases: '测试用例准备与审核', run: '准备或执行测试', results: '查看和审核测试结果' };
        const lines = [`当前阶段（根据工件推断）：${stages[status.stage]}`, '待审核任务：'];
        for (const [label, count] of [['画像', status.profile], ['条款', status.clauses], ['用例', status.cases]] as const) {
          lines.push(`  ${label}：${count.pending ?? '未知'} / ${count.total ?? '未知'}`);
          for (const issue of count.issues) lines.push(`    ${issue.location}：${issue.message}`);
        }
        const run = status.latestRun;
        if (run.state === 'ready') {
          lines.push(`  最新运行待裁决预期：${run.pendingDispositions}`);
          lines.push(`上一次测试：${run.runId}，开始时间 ${run.start}，运行状态 ${run.status}，结果 ${run.resultStatus}`);
          lines.push(`  用例结果：${Object.entries(run.counts).map(([key, value]) => `${key} ${value}`).join('，')}`);
        } else {
          lines.push('  最新运行待裁决预期：未知');
          const label = run.state === 'missing' ? '缺失' : run.state === 'incomplete' ? '未完成' : '损坏';
          lines.push(`上一次测试：${label}${run.runId ? `（${run.runId}）` : ''}${run.start ? `，开始时间 ${run.start}` : ''}${run.status ? `，运行状态 ${run.status}` : ''}${run.error ? `：${run.error}` : ''}`);
        }
        if (status.approvedProfiles.length) {
          lines.push('已确认画像：');
          for (const { name, by } of status.approvedProfiles) lines.push(`  ${name} · 确认人：${escapeTerminalLine(by)}`);
        }
        return { kind: 'log', code: 0, lines };
      } catch (error) {
        if (signal.aborted) throw error;
        return { kind: 'log', code: 3, lines: [`状态读取失败：${error instanceof Error ? error.message : String(error)}`] };
      }
    }
    const projectIndex = tokens.indexOf('--project');
    if (tokens[0] === 'review') {
      let args: CliArgs;
      try {
        args = parseArgs(tokens);
        if (session && projectIndex < 0) args.project = session.project;
      } catch (error) { return { kind: 'log', code: 2, lines: [error instanceof Error ? error.message : String(error)] }; }
      // clauses/cases 视图在打开界面前按模块位置参数精确校验；宿主读取异常照常向上传播，不当作参数错误。
      if (args.view === 'clauses' || args.view === 'cases') {
        const kind = args.view === 'clauses' ? 'requirements' : 'cases';
        const message = await moduleSelectionError(new ArtifactStore(args.project), kind, args.modules?.[0]);
        if (message !== undefined) return { kind: 'log', code: 2, lines: [message] };
      }
      return { kind: 'review', args };
    }
    let pending: ProfileFile[] | undefined;
    // init 与 profile 都经 profileCommand 合成 environments，都要把询问接到会话槽位；
    // deferReview 仅 initCommand 消费，profile 分支带上是冗余而非错误。
    // 模型阶段失败询问接到 failure 槽位；仅 init/profile/reqs/plan 接入，run 保持无人值守不询问。
    // profile 是多步骤合成可跳过失败步骤，其余单任务默认无跳过语义；命令可显式传 allowSkip 覆盖该默认。
    // 槽位未登记（无宿主组件）时不注入，命令按既往行为失败退出。
    const asksFailure = tokens[0] === 'init' || tokens[0] === 'profile' || tokens[0] === 'reqs' || tokens[0] === 'plan';
    const failureHandler = asksFailure && failure ? failure.current : undefined;
    const withFailure = failureHandler
      ? { ...deps, failurePrompt: (info: { title: string; reason: string; detail: string; allowSkip?: boolean }) =>
          failureHandler({ ...info, allowSkip: info.allowSkip ?? tokens[0] === 'profile' }) }
      : deps;
    const commandDeps = tokens[0] === 'init' || tokens[0] === 'profile'
      ? { ...withFailure, init: { ...deps.init, deferReview: (only: ProfileFile[]) => { pending = only; },
          ask: (request: { candidates: string[] }) => ask ? ask.current?.(request) ?? Promise.resolve(undefined) : Promise.resolve(undefined) } }
      : withFailure;
    const lines: string[] = [];
    const argv = session && projectCommands.has(tokens[0]!) && projectIndex < 0 ? [...tokens, '--project', session.project] : tokens;
    const sessionId = session?.currentId;
    let missing = false;
    const dependencies = sessionId === undefined ? commandDeps : withSessionUsageContext(commandDeps, sessionId, line => {
      missing = true;
      if (onProgress) onProgress(line, 'warning');
      else lines.push(line);
    });
    const scope = registerSettle && modelCommands.has(tokens[0]!) ? createUsageObservationScope() : undefined;
    const markMissing = async () => {
      if (missing && session && sessionId !== undefined) {
        await usage?.markMissing(projectIndex < 0 ? session.project : tokens[projectIndex + 1]!, sessionId);
      }
    };
    if (scope) registerSettle?.(async () => { await scope.flush(); await markMissing(); });
    try {
      const fixedDiagnosticLineIndices: number[] = [];
      const result: Extract<SlashCommandResult, { kind: 'log' }> = { kind: 'log', code: 0, lines };
      result.code = await cliMain(argv, { dependencies: scope ? { ...dependencies, usageObservationScope: scope } : dependencies, signal,
        log: (line) => { lines.push(line); onProgress?.(line); }, onCancelled: () => { result.cancelled = true; },
        onFixedDiagnostic: () => { fixedDiagnosticLineIndices.push(lines.length - 1); } });
      if (result.code === 0 && !result.cancelled && pending?.length) {
        return { kind: 'review', args: { project: parseArgs(argv).project, view: 'profile', only: pending }, lines };
      }
      if (fixedDiagnosticLineIndices.length) result.fixedDiagnosticLineIndices = fixedDiagnosticLineIndices;
      return result;
    } finally { if (!scope) await markMissing(); }
  }
}

type SessionChatContext = { summary?: string; turns: ContextTurn[] };

/** 旁支问答：仅在内存保留，供后续 /btw 引用，不进入主上下文与会话存档。 */
export interface BtwExchange { question: string; answer: string }
/** 后续 /btw 引用的最近旁支问答上限。 */
export const BTW_HISTORY_LIMIT = 20;

/** 追加一条旁支问答，只保留最近 BTW_HISTORY_LIMIT 条（淘汰最旧）。 */
export function appendBtwExchange(history: readonly BtwExchange[], exchange: BtwExchange): BtwExchange[] {
  return [...history, exchange].slice(-BTW_HISTORY_LIMIT);
}

/** 把旁支问答展开为消息对；begin 标记 0，压缩覆盖主对话时一并丢弃。 */
export function btwTurns(history: readonly BtwExchange[]): ContextTurn[] {
  return history.flatMap(exchange => [
    { role: 'user' as const, content: exchange.question, begin: 0 },
    { role: 'assistant' as const, content: exchange.answer, begin: 0 },
  ]);
}

/** 旁支提问：基于主对话与最近旁支问答回答一次；不持久化，返回规范化问题与脱敏回答供调用方维护历史。 */
export async function btwReply(project: string, context: SessionChatContext, history: readonly BtwExchange[], text: string, snapshot: string | undefined,
  deps: CommandDependencies, signal: AbortSignal): Promise<BtwExchange> {
  let question = text;
  const answer = await generateChatReply(project, { summary: context.summary, turns: [...context.turns, ...btwTurns(history)] }, text, snapshot,
    deps, signal, false, undefined, undefined, 'btw', normalized => { question = normalized; });
  return { question, answer };
}

export function chatReply(project: string, history: ChatMessage[], text: string, deps: CommandDependencies, signal: AbortSignal): Promise<string> {
  // 一次性调用没有会话持久化：无快照、无压缩提交，仅发送调用方给定的历史。
  // begin 用升序假修订号：触发压缩时按 begin 过滤被覆盖轮次，恰好保留最近的轮次。
  return generateChatReply(project, { turns: history.map((message, index) => ({ ...message, begin: index + 1 })) }, text, undefined, deps, signal, false);
}

/** 单次压缩模型调用：与聊天请求相同的边界记账，用途标记 compact；压缩指令已内嵌在 prompt 中，不传 system。 */
async function summarizeWith(
  candidate: ModelCandidate,
  prompt: string, compactSignal: AbortSignal,
  ctx: { ref: string; observer: ReturnType<typeof createCommandUsageObserver>; scope: ReturnType<typeof createUsageObservationScope>; signal: AbortSignal },
): Promise<string> {
  let started = false;
  let receipt: TokenUsage | null = null;
  let response: Awaited<ReturnType<typeof generateText>>;
  try {
    response = await generateText({
      model: atGenerateBoundary(candidate.model, () => { started = true; }, usage => { receipt = usage; }),
      maxRetries: 0,
      messages: [{ role: 'user', content: prompt }],
      abortSignal: compactSignal,
      maxOutputTokens: outputTokenLimitForEstimate(parseModelRef(ctx.ref).contextWindow, estimateTokens([prompt])),
    });
    if (started) ctx.scope.enqueue(ctx.observer, { ref: ctx.ref, purpose: 'compact', status: 'success', usage: receipt });
    return response.text;
  } catch (error) {
    if (started) ctx.scope.enqueue(ctx.observer, { ref: ctx.ref, purpose: 'compact', status: isSessionCancellation(ctx.signal, error) ? 'cancelled' : 'error', usage: receipt });
    throw error;
  }
}

async function generateChatReply(
  project: string, context: SessionChatContext, text: string, snapshot: string | undefined,
  deps: CommandDependencies, signal: AbortSignal, normalizeInHost: boolean,
  configSnapshot?: UserModelConfig,
  suspendCompaction?: (coversTo: number, summary: string) => void,
  command: 'chat' | 'btw' = 'chat',
  /** 回报本轮输入的实际发送形态（脱敏后），供旁支提问保存规范化问题。 */
  onNormalizeInput?: (text: string) => void,
): Promise<string> {
  const artifacts = new ArtifactStore(project);
  reportProgress('读取模型配置');
  const modelContext = await loadModelContext(artifacts, deps, configSnapshot);
  const { config, redactor } = modelContext;
  signal.throwIfAborted();
  const tools = createChatTools({ artifacts, approvals: await Approvals.load(artifacts) });
  const toolSchemaTokens = estimateToolSchemaTokens(tools);
  // 旁支提问与一次性调用没有宿主规范化边界，问题按发送口径脱敏后再回报。
  onNormalizeInput?.(normalizeInHost ? text : redactor.displayText(text));
  // 不再在系统提示注入项目摘要；四项统计已随 begin 快照持久化并附着在用户消息上。
  // 同时保护仍在内存、已恢复的上下文和本轮输入；拒绝调用，不改写任一份已规范化的消息。
  // 一次性/旁支调用走脱敏后继续的路径，不做整轮拒绝，无需扫描。
  const secretHit = normalizeInHost && [...context.turns.map(turn => turn.content), ...(context.summary ? [context.summary] : []), text]
    .some(content => redactor.containsKnownSecret(content));
  if (normalizeInHost && secretHit) {
    throw new Error('聊天历史命中当前配置密钥，未调用模型。原历史未修改；请使用 /clear 开始新会话。');
  }
  // 请求消息：固定系统指令 + 摘要前置 + 完整有效上下文 + 本轮输入附快照；不再有 20 条切片。
  // 持久化宿主已规范化输入和历史；独立调用没有该边界，需要就地处理。
  const toRequestMessages = (ctx: SessionChatContext) => {
    const built = buildChatMessages(ctx.summary, ctx.turns, text, snapshot);
    return normalizeInHost ? built : built.map(message => ({ ...message, content: redactor.displayText(message.content) }));
  };
  let messages = toRequestMessages(context);
  const requestFetch: typeof fetch = async (input, init) => {
    try {
      const request = new Request(input, init);
      const url = new URL(request.url);
      // 查询参数不参与诊断，全部省略以防未知凭据泄露。
      url.search = '';
      url.hash = '';
      const headers = redactor.headers(Object.fromEntries(request.headers.entries()));
      const contentType = request.headers.get('content-type') ?? '';
      const rawBody = request.body ? await request.clone().text() : '';
      const body = rawBody ? redactor.body(rawBody, contentType) : undefined;
      const record = { time: new Date().toISOString(), method: request.method, url: redactor.url(url.toString()), headers, body };
      const directory = path.join(deps.userConfigHome ?? os.homedir(), '.crosscheck');
      await mkdir(directory, { recursive: true });
      await appendFile(path.join(directory, 'chat-requests.jsonl'), `${JSON.stringify(record)}\n`, { mode: 0o600 });
    } catch { /* 调试日志不能影响实际请求。 */ }
    return globalThis.fetch(input, init);
  };
  const factories = modelContext.deps.modelOptions.factories;
  const modelDeps = { ...modelContext.deps, modelOptions: { ...modelContext.deps.modelOptions, factories: {
    anthropic: (settings: Parameters<typeof builtinFactories.anthropic>[0]) => (factories?.anthropic ?? builtinFactories.anthropic)({ ...settings, fetch: requestFetch }),
    openai: (settings: Parameters<typeof builtinFactories.openai>[0]) => (factories?.openai ?? builtinFactories.openai)({ ...settings, fetch: requestFetch }),
  } } };
  const models = resolveModels(config, 'planner', modelDeps, () => {});
  const observer = createCommandUsageObserver(project, command, 'planner', config.pricing, deps, line => console.warn(line));
  const scope = deps.usageObservationScope ?? createUsageObservationScope();
  try {
    // 输入估算达到候选窗口 80% 时先压缩再发送；持久化提交延迟到宿主 finish 时序，压缩结果仅在本次请求内先生效。
    let working = context;
    if (needsCompaction(estimateChatInput(FIXED_CHAT_SYSTEM, messages) + toolSchemaTokens, parseModelRef(models[0]!.ref).contextWindow)) {
      try {
        // 一次性路径没有宿主规范化边界：进入压缩提示词的摘要与对话先按聊天消息同口径脱敏。
        const compactSource = normalizeInHost ? context : {
          summary: context.summary === undefined ? undefined : redactor.displayText(context.summary),
          turns: context.turns.map(turn => ({ ...turn, content: redactor.displayText(turn.content) })),
        };
        const compacted = (await callWithFallback(models, async (_model, ref, candidate) => compactContext({
          summary: compactSource.summary, turns: compactSource.turns, window: parseModelRef(ref).contextWindow,
          summarize: (prompt, compactSignal) => summarizeWith(candidate, prompt, compactSignal, { ref, observer, scope, signal }),
          signal,
        }), { ...deps.resilience, signal, ...(normalizeInHost && {
          // 只在等待重试时传播取消原因；已失败的请求和共享重试逻辑的其他调用方保持原语义。
          sleep: async (ms, retrySignal) => {
            await (deps.resilience?.sleep ?? waitForRetry)(ms, retrySignal);
            retrySignal?.throwIfAborted();
          },
        }) })).value;
        // 不立即持久化：把挂起压缩交给宿主，本轮请求按压缩后上下文重建并立即发送；
        // compact 记录由宿主在 finish 成功追加 end 记录后提交。一次性调用仅在内存中过滤被覆盖轮次。
        working = { summary: compacted.summary, turns: context.turns.filter(turn => turn.begin > compacted.coversTo) };
        suspendCompaction?.(compacted.coversTo, compacted.summary);
        reportProgress('上下文已压缩，重建请求');
      } catch (error) {
        // 取消必须原样传播；其他压缩失败不改上下文，仅提示后按原上下文继续（聊天调用自身的窗口守卫兜底）。
        if (isSessionCancellation(signal, error)) throw error;
        console.warn('上下文压缩失败，将按原上下文继续');
      }
      messages = toRequestMessages(working);
    }
    const result = await runChatLoop({
      models,
      system: FIXED_CHAT_SYSTEM,
      messages: messages as ModelMessage[],
      tools,
      budget: new BudgetTracker({ steps: CHAT_MAX_STEPS, tokens: null, minutes: null }),
      signal,
      resilience: { ...deps.resilience, signal, ...(normalizeInHost && {
        // 只在等待重试时传播取消原因；已失败的请求和共享重试逻辑的其他调用方保持原语义。
        sleep: async (ms, retrySignal) => {
          await (deps.resilience?.sleep ?? waitForRetry)(ms, retrySignal);
          retrySignal?.throwIfAborted();
        },
      }) },
      observer,
      scope,
      // 工具循环不自行上报模型请求进度，这里在计算输出上限时补一条与既有聊天界面一致的提示。
      maxOutputTokens: (ref, estimated) => {
        reportProgress(`请求模型 ${ref} 生成回复`);
        return outputTokenLimitForEstimate(parseModelRef(ref).contextWindow, estimated);
      },
      redactToolOutput: (value) => redactStrings(value, (text) => redactor.displayText(text)),
      onRequestError: async (ref, error) => {
        try {
          const provider = config.providers[ref.split(':')[0]!];
          const endpoint = provider ? new URL(provider.baseURL).origin : undefined;
          const apiError = APICallError.isInstance(error) ? error : undefined;
          const requestId = apiError?.responseHeaders?.['x-request-id'];
          const record = { time: new Date().toISOString(), stage: 'model-request', ref: redactor.text(ref), endpoint: endpoint ? redactor.url(endpoint).replace(/\/$/, '') : undefined, statusCode: apiError?.statusCode, requestId: requestId && /^[\w.-]{1,128}$/.test(requestId) ? redactor.text(requestId) : undefined };
          const directory = path.join(deps.userConfigHome ?? os.homedir(), '.crosscheck');
          await mkdir(directory, { recursive: true });
          await appendFile(path.join(directory, 'chat-errors.jsonl'), `${JSON.stringify(record)}\n`, { mode: 0o600 });
        } catch { /* 日志故障不能遮盖模型调用错误。 */ }
      },
    });
    return normalizeInHost ? result : redactor.displayText(result);
  } catch (error) {
    // 取消必须保留原始身份：调用方（旁支提问）据此区分“已取消”与真实失败。
    if (normalizeInHost || isSessionCancellation(signal, error)) throw error;
    throw new Error(redactor.displayText(error instanceof Error ? error.message : '模型调用失败'));
  }
  finally { if (!deps.usageObservationScope) await scope.flush(); }
}

// 标题生成是界面元数据的尽力维护：固定死线防止挂起拖住轮次收尾，不重试（下一轮成功聊天后自然重试）。
const titleTimeoutMs = 15_000;
const titleMaxOutputTokens = 64;
const titlePrompt = '请根据以下对话生成一个不超过 10 个字的简短中文标题，概括对话主题。直接输出标题本身，不要引号、句号、前缀或任何解释。';

/** 提取模型输出的第一行非空内容并去掉包裹引号；超过 64 码点截断。 */
function extractTitle(text: string): string {
  const line = text.split('\n').map(candidate => candidate.trim()).find(candidate => candidate.length > 0) ?? '';
  const stripped = line.replace(/^["'“”「『]+|["'“”」』]+$/gu, '');
  return [...stripped].slice(0, 64).join('');
}

/** 标题提示词的对话文本：最近几轮各截 400 码点，剥离快照块（第二个空行段之后的内容）。 */
function transcriptForTitle(turns: readonly ContextTurn[]): string | null {
  const recent = turns.slice(-6);
  if (!recent.length) return null;
  return recent.map(turn => {
    const body = (turn.content.split('\n\n')[0] ?? turn.content).slice(0, 400);
    return `${turn.role === 'user' ? '用户' : '助手'}：${body}`;
  }).join('\n');
}

/** commitChat 时序内的会话标题生成：尚无标题时用最近几轮脱敏对话做一次小型模型调用；失败静默回退预览。 */
async function generateSessionTitle(store: SessionStore, state: SessionState, deps: CommandDependencies): Promise<void> {
  if (await store.title(state.currentId) !== null) return;
  const artifacts = new ArtifactStore(state.project);
  const { config, redactor, deps: modelDeps } = await loadModelContext(artifacts, deps);
  const transcript = transcriptForTitle(state.context.turns);
  if (transcript === null) return;
  // 历史命中当前配置密钥时不调用模型，与聊天请求同一防线。
  if (redactor.containsKnownSecret(transcript)) return;
  const sessionDeps = withSessionUsageContext(deps, state.currentId, () => {});
  const observer = createCommandUsageObserver(state.project, 'chat', 'planner', config.pricing, sessionDeps, () => {});
  const scope = deps.usageObservationScope ?? createUsageObservationScope();
  try {
    const models = resolveModels(config, 'planner', modelDeps, () => {});
    const signal = AbortSignal.timeout(titleTimeoutMs);
    const result = await callWithFallback(models, async (model, ref) => {
      let started = false;
      let receipt: TokenUsage | null = null;
      try {
        const response = await generateText({ model: atGenerateBoundary(model, () => { started = true; }, usage => { receipt = usage; }),
          maxRetries: 0, prompt: `${titlePrompt}\n\n${transcript}`, abortSignal: signal, maxOutputTokens: titleMaxOutputTokens });
        if (started) scope.enqueue(observer, { ref, purpose: 'title', status: 'success', usage: receipt });
        return response.text;
      } catch (error) {
        if (started) scope.enqueue(observer, { ref, purpose: 'title', status: 'error', usage: receipt });
        throw error;
      }
    }, { ...deps.resilience, retries: 0, signal });
    const title = extractTitle(result.value);
    if (title) await store.saveTitle(state.currentId, title);
  } catch { /* 标题生成失败静默：界面不提示，列表回退首条输入预览，下一轮成功聊天后重试。 */ }
  finally {
    if (!deps.usageObservationScope) { try { await scope.flush(); } catch { /* 记账失败同样静默。 */ } }
  }
}

export async function sessionCommand(args: CliArgs, log: (s: string) => void, deps: CommandDependencies, signal?: AbortSignal): Promise<number> {
  if (!(deps.session?.isTTY ?? Boolean(process.stdin.isTTY && process.stdout.isTTY))) {
    log('交互会话需要交互式终端（stdin 与 stdout 都必须是 TTY）');
    return 2;
  }
  const state: SessionState = { currentId: randomUUID(), project: await realpath(args.project), revision: 0, context: { turns: [] }, btwHistory: [] };
  const store = new SessionStore(state.project, deps.userConfigHome);
  const usage = sessionUsage(state, deps);
  const chatConfigs: ChatConfigSnapshots = new WeakMap();
  // 环境询问槽位：会话组件挂载后经 registerAsk 登记，init/profile 命令经 dispatcher 注入 deps.init.ask。
  const askSlot: { current: ((request: { candidates: string[] }) => Promise<UserEnvironmentInput[] | undefined>) | undefined } = { current: undefined };
  // 失败询问槽位：会话组件挂载后经 registerFailure 登记，init/profile/reqs/plan 失败时经 dispatcher 注入 deps.failurePrompt。
  const failureSlot: { current: ((info: { title: string; reason: string; detail: string; allowSkip: boolean }) => Promise<'retry' | 'skip' | 'abort'>) | undefined } = { current: undefined };
  // TUI 在业务结果提交成功后调用；消息对带快照块进入宿主有效上下文。
  // 标题生成在同一时序内等待完成（TUI await commitChat）：返回值保证不 reject。
  const commitChat = (input: string, snapshot: string | undefined, reply: string) => {
    const begin = state.lastChatBegin;
    if (begin === undefined) return;
    state.context = { ...state.context, turns: [...state.context.turns,
      { role: 'user', content: wrapSnapshot(input, snapshot), begin },
      { role: 'assistant', content: reply, begin }] };
    return generateSessionTitle(store, state, deps);
  };
  // 压缩成功时仅登记挂起压缩；compact 记录与上下文切换延迟到 persistence.finish 成功归档后提交。
  const suspendCompaction = (coversTo: number, summary: string) => {
    // TUI 保证同时只有一个操作活动，单字段挂起安全。
    state.pendingCompaction = { coversTo, summary };
  };
  return withInterrupt(signal, async (sig) => runSession({
    info: await loadSessionInfo(deps.userConfigHome),
    slashCommands: sessionSlashCommands,
    signal: sig,
    tokenize: tokenizeCommand,
    runSlashCommand: createDispatcher(deps, state, usage, store, askSlot, failureSlot),
    registerAsk: (handler) => { askSlot.current = handler; },
    registerFailure: (handler) => { failureSlot.current = handler; },
    persistence: createPersistence(state, store, deps, chatConfigs),
    commitChat,
    resetSession: () => { Object.assign(state, { currentId: randomUUID(), revision: 0, readonly: false, context: { turns: [] }, btwHistory: [], lastChatBegin: undefined, pendingCompaction: undefined }); },
    loadSessionUsage: async () => {
      const id = state.currentId;
      const report = await usage.read(id);
      return `会话 ID：${id}\n会话用量：${formatUsageTotal(report.total, report.incomplete)}`;
    },
    resolveReview: async (reviewArgs, operationSignal) => {
      operationSignal.throwIfAborted();
      const env = deps.env ?? process.env;
      const reviewer = resolveReviewer(env, deps.review?.userInfo);
      const artifacts = new ArtifactStore(reviewArgs.project);
      const session = await ReviewSession.open(artifacts, reviewer);
      operationSignal.throwIfAborted();
      return { session, editor: createEditorHost(artifacts, env), open: createOpener() };
    },
    chatReply: async (text, snapshot, operationSignal, onProgress, registerSettle) => {
      const id = state.currentId;
      let missing = false;
      const chatDeps = withSessionUsageContext(deps, id, line => {
        missing = true;
        if (onProgress) onProgress(line, 'warning');
        else console.warn(line);
      });
      const scope = registerSettle ? createUsageObservationScope() : undefined;
      const markMissing = async () => { if (missing) await usage.markMissing(state.project, id); };
      if (scope) registerSettle?.(async () => { await scope.flush(); await markMissing(); });
      const configSnapshot = chatConfigs.get(operationSignal);
      chatConfigs.delete(operationSignal);
      try {
        if (configSnapshot && 'error' in configSnapshot) throw configSnapshot.error;
        return await withProgress(onProgress, () => generateChatReply(state.project, state.context, text, snapshot,
          { ...chatDeps, usageObservationScope: scope }, operationSignal, true, configSnapshot?.config, suspendCompaction));
      } finally { if (!scope) await markMissing(); }
    },
    // 旁支提问：与主对话共享用量与脱敏边界，但不写存档、不改主上下文；历史仅在本进程内存中维护。
    btwReply: async (text, operationSignal, onProgress, registerSettle) => {
      const id = state.currentId;
      // 提问时的会话上下文与旁支历史在入口同步快照：读取快照期间的等待不得混入后续轮次。
      const sessionContext = { summary: state.context.summary, turns: [...state.context.turns] };
      const history = [...(state.btwHistory ?? [])];
      let missing = false;
      const btwDeps = withSessionUsageContext(deps, id, line => {
        missing = true;
        if (onProgress) onProgress(line, 'warning');
        else console.warn(line);
      });
      const scope = registerSettle ? createUsageObservationScope() : undefined;
      const markMissing = async () => { if (missing) await usage.markMissing(state.project, id); };
      if (scope) registerSettle?.(async () => { await scope.flush(); await markMissing(); });
      try {
        // 快照在提问时读取一次，附着在本轮旁支提问上，不代表后续状态。
        const artifacts = new ArtifactStore(state.project);
        const summary = await loadHomeSummary({ artifacts, approvals: await Approvals.load(artifacts) });
        operationSignal.throwIfAborted();
        const stored = await withProgress(onProgress, () => btwReply(state.project, sessionContext, history, text,
          JSON.stringify(summary), { ...btwDeps, usageObservationScope: scope }, operationSignal));
        operationSignal.throwIfAborted();
        // 防御性检查：会话已切换时不把旁支问答写入新会话的记忆。
        if (state.currentId !== id) throw new Error('会话已切换，旁支回答已丢弃');
        state.btwHistory = appendBtwExchange(state.btwHistory ?? [], stored);
        return stored.answer;
      } finally { if (!scope) await markMissing(); }
    },
    // SGR 鼠标上报：1002 除按下/释放外还上报按住拖动，会话界面据此拖动滚动条翻看历史。
    mouseTracking: (enabled) => { process.stdout.write(enabled ? '\u001b[?1002h\u001b[?1006h' : '\u001b[?1002l\u001b[?1006l'); },
  }));
}
