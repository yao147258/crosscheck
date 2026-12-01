import { AsyncLocalStorage } from 'node:async_hooks';

/** 工具类别：与 @crosscheck/agent 的工具定义共用同一份字面量，避免两处漂移。 */
export type ToolCategory = 'browser' | 'http' | 'db' | 'fixture' | 'profile' | 'requirements' | 'project';
/** 显示事件的类别：普通工具取 ToolCategory；子代理委派不属于授权类别，单独标记。 */
export type ToolCallCategory = ToolCategory | 'delegate';

/** 工具调用显示事件：start 表示开始执行，end 携带最终状态；summary 已脱敏截断。 */
export interface ToolCallDisplay {
  phase: 'start' | 'end';
  name: string;
  category: ToolCallCategory;
  summary: string;
  ok: boolean;
}

/** 进度监听器：接收一行面向用户的执行提示（模型请求、工具调用等）。 */
export interface ProgressListener {
  (text: string): void;
  /** 提供时接收结构化工具调用事件（对话流条目）；缺省只收文本行。 */
  toolCall?: (event: ToolCallDisplay) => void;
}

const storage = new AsyncLocalStorage<ProgressListener>();

/** 在异步上下文内登记进度监听器，fn 及其派生的异步调用中 reportProgress 都会送达该监听器。 */
export function withProgress<T>(listener: ProgressListener | undefined, fn: () => T): T {
  return listener ? storage.run(listener, fn) : fn();
}

/** 上报一行执行提示；没有监听器时静默忽略，监听器异常不影响实际执行。 */
export function reportProgress(text: string): void {
  try { storage.getStore()?.(text); } catch { /* 提示失败不能影响执行。 */ }
}

/** 上报工具调用显示事件；监听器缺失 toolCall、异常或无监听器时静默忽略。 */
export function reportToolCall(event: ToolCallDisplay): void {
  try { storage.getStore()?.toolCall?.(event); } catch { /* 显示失败不能影响执行。 */ }
}

/** 当前异步上下文是否已登记进度监听器（例如交互会话），用于决定是否由命令自行输出进度。 */
export function hasProgressListener(): boolean {
  return storage.getStore() !== undefined;
}

const SENSITIVE = /pass|secret|token|key|auth|cookie|credential|session/i;

/** 把工具输入概括为一行：只取顶层标量字段，跳过疑似敏感的字段与取值，并截断过长内容。 */
export function summarizeInput(input: unknown, max = 100): string {
  if (input === null || typeof input !== 'object') return '';
  const parts: string[] = [];
  for (const [key, value] of Object.entries(input)) {
    if (SENSITIVE.test(key)) continue;
    if (typeof value !== 'string' && typeof value !== 'number' && typeof value !== 'boolean') continue;
    const text = String(value).replace(/\s+/g, ' ');
    if (SENSITIVE.test(text)) continue;
    parts.push(`${key}=${text.length > 40 ? `${text.slice(0, 40)}…` : text}`);
  }
  const line = parts.join(', ');
  return line.length > max ? `${line.slice(0, max)}…` : line;
}
