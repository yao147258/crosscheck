import type { ProfileFile, UserEnvironmentInput } from '@crosscheck/core';
import type { ToolCallCategory, ToolCallDisplay } from '@crosscheck/models';
import { Box, Text, render, useApp, useBoxMetrics, useCursor, useInput, useWindowSize, type DOMElement } from 'ink';
import { createElement, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { App } from './app';
import type { ReviewEnv } from './context';
import { EnvAskForm } from './env-ask';
import { StepFailedForm } from './step-failed';
import { formatTime, safeText, SessionHeader, type SessionInfo } from './header';
import { initialRoute, type ReviewView } from './routes';

export interface ChatMessage { role: 'user' | 'assistant'; content: string }
/** 对话流中的工具调用条目：执行中实时出现，结束后原位更新状态；不进会话存档与模型上下文。 */
export interface ToolEntry { role: 'tool'; name: string; category: ToolCallCategory; summary: string; status: 'running' | 'ok' | 'failed' }

/** 信号中止可以阻止重试，但独立失败不能仅因时间重叠而归类为取消。 */
export function isSessionCancellation(signal: AbortSignal, error: unknown): boolean {
  return signal.aborted && (error === signal.reason || (error instanceof Error && error.name === 'AbortError'));
}
export type SlashCommandResult =
  | { kind: 'resume'; messages: ChatMessage[]; activate: () => void }
  | { kind: 'exit' }
  | { kind: 'clear' }
  | { kind: 'review'; args: { project: string; view?: ReviewView; modules?: string[]; runId?: string; only?: ProfileFile[] }; lines?: string[] }
  | { kind: 'picker'; title: string; items: Array<{ id: string; label: string; badge?: string; current?: boolean; disabled?: boolean }> }
  | { kind: 'log'; code: number; lines: string[]; cancelled?: boolean;
      /** 宿主保证这些递增索引指向固定诊断，且未混入用户或服务返回的文本。 */
      fixedDiagnosticLineIndices?: readonly number[]; truncateLineIndices?: readonly number[] };
export interface SlashCommandMeta { name: string; description: string }
export interface SessionProgress {
  (text: string, kind?: 'warning'): void;
  /** 提供时接收结构化工具调用事件（对话流条目）；缺省只收文本行。 */
  toolCall?: (event: ToolCallDisplay) => void;
}
/** 登记业务结果确定后必须等待的收尾；收尾不受本次业务取消控制。 */
export type RegisterSessionSettle = (settle: () => Promise<void>) => void;
export interface SessionPersistence {
  readonly isReadonly?: boolean;
  begin: (operation: 'chat' | 'slash', input: string, signal: AbortSignal, warn?: (message: string) => void) => Promise<{
    input: string;
    /** 宿主在 begin 阶段读取的四项统计快照 JSON；仅聊天操作携带。 */
    snapshot?: string;
    normalize: (text: string) => string;
    normalizeError?: (error: unknown) => string;
    normalizeStoreError?: (error: unknown) => string;
    finish: (result: { status: 'success' | 'error' | 'cancelled'; output: string; reply?: string }) => Promise<void>;
  }>;
}
export interface RunSessionOptions {
  persistence?: SessionPersistence;
  info?: SessionInfo;
  slashCommands?: SlashCommandMeta[];
  tokenize: (text: string) => string[];
  /** 普通进度仅在执行中展示；warning 同时保留在界面历史，不进入模型上下文。 */
  runSlashCommand: (tokens: string[], signal: AbortSignal, onProgress?: SessionProgress, registerSettle?: RegisterSessionSettle) => Promise<SlashCommandResult>;
  resolveReview: (args: Extract<SlashCommandResult, { kind: 'review' }>['args'], signal: AbortSignal) => Promise<ReviewEnv>;
  /** 发送聊天请求；snapshot 为宿主在 begin 阶段读取的四项统计 JSON，透传即可。 */
  chatReply: (text: string, snapshot: string | undefined, signal: AbortSignal, onProgress?: SessionProgress, registerSettle?: RegisterSessionSettle) => Promise<string>;
  /** 业务结果提交成功后由宿主登记本轮消息对；snapshot 原样透传。 */
  /** 宿主登记聊天消息对；可返回 Promise，返回值在轮次收尾内等待（实现方保证不 reject）。 */
  commitChat?: (input: string, snapshot: string | undefined, reply: string) => void | Promise<void>;
  /** 宿主登记环境询问处理器；传入 undefined 注销。会话挂载时登记、卸载时注销。 */
  registerAsk?: (handler: ((request: { candidates: string[] }) => Promise<UserEnvironmentInput[] | undefined>) | undefined) => void;
  /** 宿主登记模型阶段失败询问处理器；传入 undefined 注销。allowSkip 表示多步骤合成可跳过继续。 */
  registerFailure?: (handler: ((info: { title: string; reason: string; detail: string; allowSkip: boolean }) => Promise<'retry' | 'skip' | 'abort'>) | undefined) => void;
  resetSession: () => void;
  loadSessionUsage: () => Promise<string>;
  /** 开关终端鼠标上报；聊天界面启用以响应滚轮，进入审核界面时关闭。 */
  mouseTracking?: (enabled: boolean) => void;
  signal?: AbortSignal;
}

const SPINNER = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];
// 分类图标取 BMP 几何符号，避免终端 emoji 字体缺失或宽度不一致。
const TOOL_ICONS: Record<ToolCallCategory, string> = {
  browser: '▣', http: '⇄', db: '▤', fixture: '⚙', profile: '◈', requirements: '☰', project: '▦', delegate: '↳',
};
const TOOL_SUMMARY = (count: number) => `…（已折叠 ${count} 次工具调用，Ctrl+O 展开）`;
// 执行提示只显示最近若干行，避免刷屏。
const ACTIVITY_LINES = 6;
// 会话选择候选的可见窗口行数；超出时以高亮项为中心滚动。
const PICKER_WINDOW = 8;
const MODEL_COMMANDS = new Set(['init', 'profile', 'reqs', 'plan', 'run']);
const SESSION_CONTROLS = new Set(['clear', 'exit', 'sessions', 'resume']);
const errorMessage = (error: unknown) => error instanceof Error ? error.message : String(error);
const USAGE_UNAVAILABLE = '会话用量：统计不完整（无法读取）';
// SGR 鼠标上报序列（ink 已去掉开头的 ESC），按钮码 64/65 为滚轮上/下，4/8/16 位为修饰键。
const MOUSE = /^\[<(\d+);\d+;\d+[Mm]$/;
const WHEEL_STEP = 3;
// 滚动条只画滑块不画轨道；两端用半截粗线收窄，呈圆角效果。
const thumbChar = (index: number, length: number) => length === 1 ? '┃' : index === 0 ? '╻' : index === length - 1 ? '╹' : '┃';

export function SessionApp({ options }: { options: RunSessionOptions }) {
  const { exit } = useApp();
  const { rows, columns } = useWindowSize();
  const content = useRef<DOMElement>(null);
  const { height } = useBoxMetrics(content);
  const inputHeight = Math.min(3, Math.max(1, rows));
  const launchedAt = useMemo(() => formatTime(new Date()), []);
  const [messages, setMessages] = useState<Array<ChatMessage & { reportLines?: Array<{ text: string; truncate: boolean }> } | ToolEntry>>([]);
  const [input, setInput] = useState('');
  const inputRef = useRef('');
  // 光标位置按输入文本的码点索引（避免拆散代理对）；方向键移动，插入与删除都发生在光标处。
  const [caret, setCaret] = useState(0);
  const caretRef = useRef(0);
  const updateCaret = (value: number) => { caretRef.current = value; setCaret(value); };
  const updateInput = (value: string) => {
    inputRef.current = value;
    setInput(value);
    // 整串替换后按新串长度钳制光标，避免悬空引用。
    updateCaret(Math.min(caretRef.current, [...value].length));
  };
  // 候选高亮：↑/↓ 在候选列表内移动高亮，Tab 用高亮项补全；编辑输入时重置为第一项。
  const [hintIndex, setHintIndex] = useState(0);
  const hintIndexRef = useRef(0);
  const updateHintIndex = (value: number) => { hintIndexRef.current = value; setHintIndex(value); };
  const matchCommands = (text: string) => {
    if (!text.startsWith('/')) return [];
    const prefix = text.slice(1);
    return (options.slashCommands ?? []).filter((command) => command.name.startsWith(prefix));
  };
  const [busy, setBusy] = useState(false);
  // 工具调用条目默认折叠：只显示执行中的条目，Ctrl+O 展开全部历史条目。
  const [toolExpanded, setToolExpanded] = useState(false);
  const [sessionUsage, setSessionUsage] = useState<string>();
  const operation = useRef<AbortController | undefined>(undefined);
  const usageRevision = useRef(0);
  const refreshUsage = useCallback(async () => {
    const revision = ++usageRevision.current;
    let usage: string;
    try { usage = await options.loadSessionUsage(); }
    catch { usage = USAGE_UNAVAILABLE; }
    if (revision === usageRevision.current) setSessionUsage(usage);
  }, [options.loadSessionUsage]);
  useEffect(() => {
    void refreshUsage();
    return () => { usageRevision.current++; };
  }, [refreshUsage]);
  const [review, setReview] = useState<{
    env: ReviewEnv;
    args: Extract<SlashCommandResult, { kind: 'review' }>['args'];
    close: (error?: Error, cancelled?: boolean) => void;
  }>();
  // 环境询问接管：命令执行中经 registerAsk 打开表单，resolve 前先清状态保证接结果即卸载。
  const [ask, setAsk] = useState<{ request: { candidates: string[] }; resolve: (answer: UserEnvironmentInput[] | undefined) => void }>();
  const askActive = useRef(false);
  useEffect(() => {
    options.registerAsk?.((request) => new Promise((resolve) => {
      askActive.current = true;
      setAsk({ request, resolve: (answer) => { askActive.current = false; setAsk(undefined); resolve(answer); } });
    }));
    return () => options.registerAsk?.(undefined);
  }, [options.registerAsk]);
  // 失败询问接管：命令模型阶段失败时打开处置界面，选择后命令按决定继续或收尾。
  const [failure, setFailure] = useState<{ info: { title: string; reason: string; detail: string; allowSkip: boolean }; resolve: (decision: 'retry' | 'skip' | 'abort') => void }>();
  useEffect(() => {
    options.registerFailure?.((info) => new Promise((resolve) => {
      setFailure({ info, resolve: (decision) => { setFailure(undefined); resolve(decision); } });
    }));
    return () => options.registerFailure?.(undefined);
  }, [options.registerFailure]);
  // 会话交互选择：斜杠命令返回候选后由 ↑/↓ 与 Enter 驱动，Enter 按所选 ID 重新提交命令。
  // ref 同步跟踪最新候选：连续按键事件可能先于 React 重渲染到达，仅用状态会让下一次
  // Enter 仍落在已关闭的候选上，误提交所选会话。
  const [picker, setPickerState] = useState<Extract<SlashCommandResult, { kind: 'picker' }> & { index: number }>();
  const pickerRef = useRef<Extract<SlashCommandResult, { kind: 'picker' }> & { index: number } | undefined>(undefined);
  const updatePicker = (value: typeof picker) => { pickerRef.current = value; setPickerState(value); };
  const reviewActive = useRef(false);
  const externalAbort = useRef(false);
  // 提示列表占据输入框下方的行数，相应压缩消息视口。
  const hintItems = busy ? [] : matchCommands(input);
  // 会话选择候选窗口：以高亮项为中心，最多显示 PICKER_WINDOW 行候选与一行标题。
  const pickerWindow = picker ? (() => {
    const start = Math.max(0, Math.min(picker.index - (PICKER_WINDOW >> 1), picker.items.length - PICKER_WINDOW));
    return picker.items.slice(start, start + PICKER_WINDOW).map((item, offset) => ({ item, index: start + offset }));
  })() : [];
  const hintHeight = hintItems.length + (picker ? pickerWindow.length + 1 : 0);
  const viewport = Math.min(height || Math.max(0, rows - inputHeight - hintHeight), Math.max(0, rows - inputHeight - hintHeight));
  // 输入框与提示区不写终端最后一列：Windows 控制台写满末行最后一列会立即换行并整屏上滚，导致光标错位。
  // 消息视口不含末行，可占满整宽，滚动条贴最右列。
  const width = Math.max(1, columns - 1);
  const fullWidth = Math.max(1, columns);
  // 向上翻看的行数，0 表示贴底跟随最新内容。
  const [scrollUp, setScrollUp] = useState(0);
  const maxScroll = Math.max(0, height - viewport);
  const offset = Math.min(scrollUp, maxScroll);
  const scrollBy = (delta: number) => setScrollUp((value) => Math.max(0, Math.min(maxScroll, Math.min(value, maxScroll) + delta)));
  // 执行中的实时提示与计时；tick 驱动转圈动画与耗时刷新。
  const [activity, setActivity] = useState<string[]>([]);
  const [startedAt, setStartedAt] = useState(0);
  const [tick, setTick] = useState(0);
  useEffect(() => {
    if (!busy) return;
    const timer = setInterval(() => setTick((value) => value + 1), 120);
    return () => clearInterval(timer);
  }, [busy]);
  useEffect(() => {
    if (review || ask) return;
    options.mouseTracking?.(true);
    return () => options.mouseTracking?.(false);
  }, [review, ask, options.mouseTracking]);
  const append = (role: ChatMessage['role'], content: string) => setMessages((items) => [...items, { role, content }]);
  const cancel = useCallback(() => {
    externalAbort.current = true;
    operation.current?.abort();
    if (!operation.current && !reviewActive.current) exit(2);
  }, [exit]);
  useEffect(() => {
    options.signal?.addEventListener('abort', cancel, { once: true });
    if (options.signal?.aborted) cancel();
    return () => options.signal?.removeEventListener('abort', cancel);
  }, [options.signal, cancel]);
  const submit = async (text: string) => {
    if (operation.current || reviewActive.current || askActive.current || externalAbort.current) return;
    const controller = new AbortController();
    let activeController = controller;
    operation.current = controller;
    setBusy(true);
    setScrollUp(0);
    setActivity([]);
    setStartedAt(Date.now());
    // 只接收本次操作的提示，操作结束后迟到的提示直接丢弃。
    const warnings = new Set<string>();
    const progress: SessionProgress = (line, kind) => {
      if (operation.current !== activeController || (activeController !== controller && kind !== 'warning')) return;
      if (kind === 'warning') warnings.add(line);
      const lines = line.split('\n').filter((item) => item.trim());
      if (lines.length) setActivity((items) => [...items, ...lines].slice(-ACTIVITY_LINES));
    };
    // 工具调用条目：start 追加执行中条目，end 原位更新最近一个同名条目；操作结束后迟到的事件直接丢弃。
    progress.toolCall = (event) => {
      if (operation.current !== activeController) return;
      setMessages((items) => {
        if (event.phase === 'start') return [...items, { role: 'tool', name: event.name, category: event.category, summary: event.summary, status: 'running' }];
        for (let i = items.length - 1; i >= 0; i--) {
          const item = items[i]!;
          if (item.role === 'tool' && item.status === 'running' && item.name === event.name) {
            const next = [...items];
            next[i] = { ...item, status: event.ok ? 'ok' : 'failed' };
            return next;
          }
        }
        return items;
      });
    };
    const settleTasks: Array<() => Promise<void>> = [];
    const registerSettle: RegisterSessionSettle = settle => { settleTasks.push(settle); };
    type SavedOperation = Awaited<ReturnType<SessionPersistence['begin']>>;
    type Outcome = Parameters<SavedOperation['finish']>[0];
    let saved: SavedOperation | undefined;
    let outcome: Outcome | undefined;
    let failure: Error | undefined;
    let reviewOutput: string | undefined;
    const safeError = (error: unknown) => saved?.normalizeError?.(error) ?? saved?.normalize(errorMessage(error)) ?? errorMessage(error);
    const slash = text.startsWith('/');
    let refresh = !slash;
    let quitting = false;
    const settleUsage = async () => {
      let usageFailed = false;
      for (const settle of settleTasks.splice(0)) {
        try { await settle(); }
        catch { usageFailed = true; }
      }
      if (refresh) {
        refresh = false;
        await refreshUsage();
      }
      if (usageFailed) {
        setSessionUsage(USAGE_UNAVAILABLE);
        warnings.add('用量收尾失败，本次统计不完整');
      }
      for (const warning of warnings) append('assistant', warning);
      warnings.clear();
    };
    const finalize = async () => {
      // 普通操作先归档再等账本；嵌入审核的结果直到审核返回才确定。
      let committed = !saved;
      if (saved && outcome) {
        // 把最终状态放在初始化日志前，避免长日志截断时丢失状态说明。
        const archived = reviewOutput ? { ...outcome, output: `${outcome.output}\n${reviewOutput}` } : outcome;
        try { await saved.finish(archived); committed = true; }
        catch (error) { append('assistant', `会话结果保存失败，未加入模型历史：${saved.normalizeStoreError?.(error) ?? safeError(error)}`); }
      }
      if (committed && outcome?.reply !== undefined) {
        await options.commitChat?.(saved?.input ?? text, saved?.snapshot, outcome.reply);
      }
      await settleUsage();
      reviewActive.current = false;
      operation.current = undefined;
      setBusy(false);
      setActivity([]);
      // Ink 只接收新建的安全异常；不传递原始堆栈、cause 或其他字段。
      if (externalAbort.current) exit(failure ? new Error(saved ? safeError(failure) : '会话中断时发生错误') : 2);
      else if (quitting) exit(0);
    };
    try {
      let tokens: string[] = [];
      let tokenizeError: unknown;
      if (slash) {
        try { tokens = options.tokenize(text.slice(1)); }
        catch (error) { tokenizeError = error; }
      }
      const command = tokens[0] ?? (tokenizeError ? text.slice(1).trim().split(/\s+/, 1)[0] : undefined);
      // 用量账本本身只读；仅损坏会话跳过归档，可写会话仍按普通命令记录。
      const readOnlyUsage = command === 'usage' && options.persistence?.isReadonly;
      if (options.persistence && !readOnlyUsage && (!slash || !SESSION_CONTROLS.has(command ?? ''))) {
        try { saved = await options.persistence.begin(slash ? 'slash' : 'chat', text, controller.signal, line => progress(line, 'warning')); }
        catch (error) {
          append('assistant', `会话开始失败，未执行操作：${errorMessage(error)}`);
          return;
        }
      }
      append('user', slash ? text : saved?.input ?? text);
      controller.signal.throwIfAborted();
      if (tokenizeError) throw tokenizeError;
      if (slash) {
        refresh = MODEL_COMMANDS.has(command ?? '');
        const result = await options.runSlashCommand(tokens, controller.signal, progress, registerSettle);
        // 已返回的日志代表确定的业务结果；取消不得覆盖结果，但仍能阻止界面切换。
        if (result.kind !== 'log') controller.signal.throwIfAborted();
        if (result.kind === 'exit') { quitting = true; return; }
        if (result.kind === 'picker') {
          // 候选展示是确定结果：按成功归档标题，选择动作随后以新命令进入归档。
          outcome = { status: 'success', output: result.title };
          updatePicker({ ...result, index: Math.max(0, result.items.findIndex(item => !item.disabled)) });
          return;
        }
        if (result.kind === 'clear' || result.kind === 'resume') {
          // 恢复读取不改变宿主状态；通过取消检查后同步切换 ID、修订、界面消息与宿主上下文。
          if (result.kind === 'resume') {
            result.activate();
            setMessages(result.messages);
          } else {
            options.resetSession();
            setMessages([{ role: 'assistant', content: '已清空对话历史' }]);
          }
          setSessionUsage(undefined);
          refresh = true;
          return;
        }
        if (result.kind === 'log') {
          const lines = [`退出码 ${result.code}`, ...result.lines];
          const output = lines.join('\n');
          const archiveLines = [lines[0]!];
          if (saved) {
            // 连续的自由文本一起脱敏，避免把跨行 JSON 或密钥拆开。
            let start = 0;
            for (const index of result.fixedDiagnosticLineIndices ?? []) {
              if (start < index) archiveLines.push(saved.normalize(result.lines.slice(start, index).join('\n')));
              archiveLines.push(result.lines[index]!);
              start = index + 1;
            }
            if (start < result.lines.length) archiveLines.push(saved.normalize(result.lines.slice(start).join('\n')));
          }
          outcome = { status: result.cancelled ? 'cancelled' : result.code === 0 ? 'success' : 'error', output: saved ? archiveLines.join('\n') : output };
          if (result.truncateLineIndices) {
            const truncate = new Set(result.truncateLineIndices);
            const reportLines = lines.map((text, index) => ({ text, truncate: truncate.has(index - 1) }));
            setMessages(items => [...items, { role: 'assistant', content: '', reportLines }]);
          } else append('assistant', output);
        }
        if (result.kind === 'review') {
          if (result.lines?.length) {
            const output = result.lines.join('\n');
            append('assistant', output);
            reviewOutput = saved?.normalize(output) ?? output;
          }
          const env = await options.resolveReview(result.args, controller.signal);
          controller.signal.throwIfAborted();
          // 先结算用量，再让审核接管输入；收尾期间的 Ctrl+C 不撤销已完成的交接准备。
          await settleUsage();
          if (externalAbort.current) controller.signal.throwIfAborted();
          const reviewController = new AbortController();
          activeController = reviewController;
          operation.current = reviewController;
          reviewActive.current = true;
          let closing = false;
          setReview({ env: { ...env, signal: reviewController.signal, normalizeError: saved?.normalize ?? env.normalizeError }, args: result.args, close: (error, cancelled) => {
            if (closing) return;
            closing = true;
            const interrupted = cancelled || reviewController.signal.aborted;
            failure = error;
            const message = error ? `审核错误：${safeError(error)}` : interrupted ? '审核已取消' : '审核已结束';
            outcome = { status: error ? 'error' : interrupted ? 'cancelled' : 'success', output: message };
            setBusy(true);
            setReview(undefined);
            if (saved || error) append('assistant', message);
            void finalize();
          } });
          setBusy(false);
          setActivity([]);
          return;
        }
      } else {
        const raw = await options.chatReply(saved?.input ?? text, saved?.snapshot, controller.signal, progress, registerSettle);
        controller.signal.throwIfAborted();
        const reply = saved ? saved.normalize(raw) : raw;
        outcome = { status: 'success', output: reply, reply };
        append('assistant', reply);
      }
    } catch (error) {
      const cancelled = isSessionCancellation(controller.signal, error);
      if (!cancelled) failure = error instanceof Error ? error : new Error(String(error));
      const output = cancelled ? '操作已中断' : `错误：${safeError(error)}`;
      outcome = { status: cancelled ? 'cancelled' : 'error', output };
      append('assistant', output);
    } finally {
      if (!reviewActive.current) await finalize();
    }
  };
  // 把终端真实光标定位进输入框：空闲时显示在输入文本末尾，busy 或进入审核时隐藏。
  // useCursor 要求在渲染期间调用（经 useInsertionEffect 在 commit 阶段传播）。
  const cursor = useCursor();
  if (busy || review || ask || reviewActive.current) cursor.setCursorPosition(undefined);
  else {
    // 显示宽度：CJK 等全角字符按 2 列计，近似值足够光标定位。
    // 光标 x 按光标前子串的显示宽度计算，与输入光标位置一致。
    const chars = [...safeText(input)];
    const textWidth = chars.slice(0, Math.min(caret, chars.length)).reduce((sum, ch) => sum + ((ch.codePointAt(0) ?? 0) > 0xFF ? 2 : 1), 0);
    const x = Math.min(2 + textWidth, Math.max(0, width - 1));
    // Ink 仅在末行有内容、输出不以换行结尾时需要补偿一行。
    const cursorOffset = viewport + inputHeight + hintHeight >= rows ? 1 : 0;
    const y = viewport + (inputHeight >= 3 ? 1 : 0) + cursorOffset;
    cursor.setCursorPosition({ x, y });
  }
  useInput((value, key) => {
    if (reviewActive.current) return;
    if (askActive.current) return;
    // 鼠标事件一律不进入输入框；滚轮按固定行数翻看。
    const mouse = MOUSE.exec(value);
    if (mouse) {
      const button = Number(mouse[1]) & ~0x1c;
      if (button === 64 || button === 65) scrollBy(button === 64 ? WHEEL_STEP : -WHEEL_STEP);
      return;
    }
    if (key.ctrl && value === 'c') {
      if (operation.current) operation.current.abort();
      else if (pickerRef.current) updatePicker(undefined);
      else append('assistant', '使用 /exit 退出会话');
      return;
    }
    // Ctrl+O 切换工具调用条目展开/折叠；执行中同样可用，不受输入禁用影响。
    if (key.ctrl && value === 'o') {
      setToolExpanded((expanded) => !expanded);
      return;
    }
    const idle = !busy && !operation.current;
    // 会话选择候选打开时接管按键：↑/↓ 在可恢复项间移动，Enter 提交所选会话，其余按键关闭候选。
    // 候选读取走 ref：状态重渲染前的连续事件仍需看到已关闭的候选。
    const activePicker = idle ? pickerRef.current : undefined;
    if (activePicker) {
      if (key.upArrow || key.downArrow) {
        const delta = key.upArrow ? -1 : 1;
        let next = activePicker.index;
        for (let count = 0; count < activePicker.items.length; count++) {
          next = (next + delta + activePicker.items.length) % activePicker.items.length;
          if (!activePicker.items[next]?.disabled) break;
        }
        updatePicker({ ...activePicker, index: next });
        return;
      }
      if (key.return) {
        const item = activePicker.items[activePicker.index];
        updatePicker(undefined);
        updateHintIndex(0);
        if (item && !item.disabled) void submit(`/resume ${item.id}`);
        return;
      }
      if (key.escape) { updatePicker(undefined); return; }
      updatePicker(undefined);
    }
    // 翻页在执行中同样可用；↑/↓ 在没有命令候选时逐行滚动。
    if (key.pageUp || key.pageDown) {
      const page = Math.max(1, viewport);
      scrollBy(key.pageUp ? page : -page);
      return;
    }
    if ((key.upArrow || key.downArrow) && !(idle && matchCommands(inputRef.current).length)) {
      scrollBy(key.upArrow ? 1 : -1);
      return;
    }
    if (!idle) return;
    if (key.return) {
      const text = inputRef.current.trim();
      updateHintIndex(0);
      updateInput('');
      if (text) void submit(text);
    } else if (key.upArrow || key.downArrow) {
      const matches = matchCommands(inputRef.current);
      updateHintIndex((hintIndexRef.current + (key.upArrow ? -1 : 1) + matches.length) % matches.length);
    } else if (key.leftArrow || key.rightArrow) {
      const length = [...inputRef.current].length;
      updateCaret(Math.max(0, Math.min(length, caretRef.current + (key.leftArrow ? -1 : 1))));
    } else if (key.home || key.end) {
      // Home/End 直接跳到输入文本的行首或行尾（按码点计）。
      updateCaret(key.home ? 0 : [...inputRef.current].length);
    } else if (key.tab) {
      const matches = matchCommands(inputRef.current);
      if (!matches.length) return;
      const text = `/${matches[hintIndexRef.current % matches.length]!.name}`;
      updateInput(text);
      updateCaret([...text].length);
      updateHintIndex(0);
    } else if (key.backspace || key.delete) {
      updateHintIndex(0);
      // 码点级编辑：backspace 删除光标前一个字符，delete 删除光标处一个字符。
      const chars = [...inputRef.current];
      const pos = caretRef.current;
      if (key.backspace ? pos === 0 : pos >= chars.length) return;
      chars.splice(key.backspace ? pos - 1 : pos, 1);
      updateInput(chars.join(''));
      updateCaret(key.backspace ? pos - 1 : pos);
    } else if (!key.ctrl && !key.meta && value) {
      updateHintIndex(0);
      // 粘贴等一次传入多个字符时按码点逐个插入，光标停在插入内容之后。
      const inserted = [...value];
      const chars = [...inputRef.current];
      chars.splice(caretRef.current, 0, ...inserted);
      updateInput(chars.join(''));
      updateCaret(caretRef.current + inserted.length);
    }
  });
  if (ask) return <EnvAskForm
    candidates={ask.request.candidates}
    onSubmit={(environments) => ask.resolve(environments)}
    onCancel={() => ask.resolve(undefined)}
    onAbort={() => { operation.current?.abort(); ask.resolve(undefined); }} />;
  if (failure) return <StepFailedForm
    title={failure.info.title} reason={failure.info.reason} detail={failure.info.detail} allowSkip={failure.info.allowSkip}
    onDecision={(decision) => failure.resolve(decision)} />;
  if (review) return <App env={review.env} initial={initialRoute(review.args.view, review.args.modules?.[0], review.args.runId, review.args.only)} onExitToParent={review.close} />;
  // 折叠时隐藏已结束的工具条目，并在消息末尾提示数量；展开时不显示提示。
  const hiddenToolCount = toolExpanded ? 0 : messages.filter((m) => m.role === 'tool' && m.status !== 'running').length;
  // 滚动条：按可视比例计算滑块长度，按已翻看位置计算滑块起点。
  const thumb = maxScroll > 0 ? Math.max(1, Math.round(viewport * viewport / height)) : 0;
  const thumbStart = maxScroll > 0 ? Math.round((maxScroll - offset) / maxScroll * (viewport - thumb)) : 0;
  return <Box flexDirection="column" height={Math.max(1, rows)} width={fullWidth}>
    <Box height={viewport} overflow="hidden" flexShrink={0}>
      <Box ref={content} position="absolute" top={-(maxScroll - offset)} width={Math.max(1, fullWidth - 2)} flexDirection="column">
        <SessionHeader info={options.info} width={Math.max(1, fullWidth - 2)} busy={busy} launchedAt={launchedAt} usage={sessionUsage} />
        {messages.map((m, i) => m.role === 'user'
          // 用户消息底色与 header 提示文字同色（gray），随终端主题保持一致
          ? <Box key={i} backgroundColor="gray"><Text color="black">{safeText(m.content)}</Text></Box>
          : m.role === 'tool'
          ? (toolExpanded || m.status === 'running'
            ? <Text key={i} color="gray" wrap="truncate-end">{`${m.status === 'running' ? '⏺' : m.status === 'ok' ? '✓' : '✗'} ${TOOL_ICONS[m.category]} ${safeText(m.name)}${m.summary ? ` ${safeText(m.summary)}` : ''}`}</Text>
            : null)
          : m.reportLines ? <Box key={i} flexDirection="column">
            {m.reportLines.map(({ text, truncate }, index) => <Text key={index} wrap={truncate ? 'truncate-end' : 'wrap'}>{safeText(text).replace(/\n/g, '\\n')}</Text>)}
          </Box> : <Text key={i}>{safeText(m.content)}</Text>)}
        {hiddenToolCount > 0 && <Text color="gray" wrap="truncate-end">{TOOL_SUMMARY(hiddenToolCount)}</Text>}
        {busy && activity.map((line, i) => <Text key={`activity-${i}`} color="gray" wrap="truncate-end">  {safeText(line)}</Text>)}
      </Box>
      {thumb > 0 && <Box position="absolute" left={fullWidth - 1} top={thumbStart} flexDirection="column">
        {Array.from({ length: thumb }, (_, i) => <Text key={i} color="gray">{thumbChar(i, thumb)}</Text>)}
      </Box>}
    </Box>
    <Box width={width} borderStyle="single" borderColor="white" borderLeft={false} borderRight={false} borderTop={inputHeight >= 3} borderBottom={inputHeight >= 2} flexShrink={0}><Text wrap="truncate-start">{busy ? `${SPINNER[tick % SPINNER.length]} 执行中 ${Math.max(0, Math.floor((Date.now() - startedAt) / 1000))}s，Ctrl+C 中断并等待清理` : `> ${safeText(input)}`}</Text></Box>
    {hintHeight > 0 && picker && <Box width={width} flexDirection="column" flexShrink={0}>
      <Text bold wrap="truncate-end">{picker.title}</Text>
      {pickerWindow.map(({ item, index }) => <Text key={item.id} bold={index === picker.index}
        color={index === picker.index ? 'white' : 'gray'} wrap="truncate-end">{`${index === picker.index ? '› ' : '  '}${item.label}${item.badge ? `（${item.badge}）` : ''}`}</Text>)}
    </Box>}
    {hintHeight > 0 && !picker && <Box width={width} flexDirection="column" flexShrink={0}>
      {hintItems.map((item, i) => <Text key={item.name} bold={i === hintIndex} color={i === hintIndex ? 'white' : 'gray'}>/{item.name} {item.description}</Text>)}
    </Box>}
  </Box>;
}

export async function runSession(options: RunSessionOptions): Promise<number> {
  if (options.signal?.aborted) return 2;
  const instance = render(createElement(SessionApp, { options }), { exitOnCtrlC: false });
  try { return await instance.waitUntilExit() === 2 ? 2 : 0; }
  finally { instance.cleanup(); }
}
