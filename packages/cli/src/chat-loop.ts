import { jsonSchema, generateText, tool, type JSONValue, type ModelMessage, type ToolSet } from 'ai';
import { z } from 'zod';
import type { AgentTool } from '@crosscheck/agent';
import type { BudgetTracker } from '@crosscheck/core';
import { atGenerateBoundary, callWithFallback, estimateTokens, reportToolCall, summarizeInput, type ModelCandidate, type ResilienceOptions, type TokenUsage, type UsageObservationScope, type UsageObserver } from '@crosscheck/models';

/** 单次提问的模型调用步数上限；步 = 一次模型调用（含携带工具调用的轮次）。 */
export const CHAT_MAX_STEPS = 60;
/** 本轮工具结果累计估算 token 上限，防止多轮查询撑爆上下文。 */
export const CHAT_TOOL_OUTPUT_TOKEN_LIMIT = 40_000;
/** 单条工具结果序列化字符上限。 */
export const CHAT_TOOL_RESULT_MAX_CHARS = 12_000;
export const CHAT_STEPS_EXHAUSTED = '未能在 60 步内完成查询，请缩小问题范围后重试。';
export const CHAT_TOOL_OUTPUT_EXHAUSTED = '本轮工具数据量已达上限，请基于已有信息作答。';

type ToolResultOutput = { type: 'json'; value: JSONValue } | { type: 'error-text'; value: string };
type ToolResultPart = { type: 'tool-result'; toolCallId: string; toolName: string; output: ToolResultOutput };

export interface ChatLoopOptions {
  models: ModelCandidate[];
  system: string;
  messages: ModelMessage[];
  tools: AgentTool[];
  budget: BudgetTracker;
  signal: AbortSignal;
  resilience?: ResilienceOptions;
  observer: UsageObserver;
  scope: UsageObservationScope;
  /** 按候选与估算输入计算 maxOutputTokens；空间不足时应抛出不可重试错误。 */
  maxOutputTokens: (ref: string, estimatedInput: number) => number;
  /** 发送前逐字段脱敏工具结果。 */
  redactToolOutput: (value: unknown) => unknown;
  /** 模型请求失败的诊断记录；异常不得传播。 */
  onRequestError?: (ref: string, error: unknown) => Promise<void>;
}

function schemaOf(schema: z.ZodType) {
  return jsonSchema(z.toJSONSchema(schema, { io: 'input' }) as Parameters<typeof jsonSchema>[0]);
}

function buildSdkTools(tools: readonly AgentTool[]): ToolSet {
  const set: ToolSet = Object.create(null);
  for (const item of tools) set[item.name] = tool({ description: item.description, inputSchema: schemaOf(item.input) });
  return set;
}

function toJsonValue(value: unknown): JSONValue {
  return value === undefined ? null : JSON.parse(JSON.stringify(value));
}

/** 单条结果超长时转为带截断提示的文本，避免破坏 JSON 结构；保证包装后序列化长度也不超过上限。 */
function capResult(value: JSONValue): JSONValue {
  const text = JSON.stringify(value);
  if (text.length <= CHAT_TOOL_RESULT_MAX_CHARS) return value;
  const note = `工具结果超过 ${CHAT_TOOL_RESULT_MAX_CHARS} 字符，仅显示截断内容`;
  const wrap = (length: number): JSONValue => ({ truncated: true, note, text: text.slice(0, length) });
  // 截断片段嵌入 JSON 时引号等字符会被转义，元数据也占长度；按实际序列化长度循环收缩。
  let length = CHAT_TOOL_RESULT_MAX_CHARS;
  let serialized = JSON.stringify(wrap(length));
  while (length > 0 && serialized.length > CHAT_TOOL_RESULT_MAX_CHARS) {
    length = Math.max(0, Math.floor((length * CHAT_TOOL_RESULT_MAX_CHARS) / serialized.length) - 8);
    serialized = JSON.stringify(wrap(length));
  }
  return wrap(length);
}

export function redactStrings(value: unknown, redact: (text: string) => string): unknown {
  if (typeof value === 'string') return redact(value);
  if (Array.isArray(value)) return value.map((item) => redactStrings(item, redact));
  if (value !== null && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, redactStrings(item, redact)]));
  return value;
}

const cancelled = (signal: AbortSignal, error: unknown): boolean => signal.aborted && (error === signal.reason || (error instanceof Error && error.name === 'AbortError'));

export async function runChatLoop(options: ChatLoopOptions): Promise<string> {
  const sdkTools = buildSdkTools(options.tools);
  const toolMap = new Map(options.tools.map((item) => [item.name, item]));
  const toolSchemaText = JSON.stringify(options.tools.map((item) => z.toJSONSchema(item.input, { io: 'input' })));
  const messages: ModelMessage[] = [...options.messages];
  let toolTokens = 0;

  while (true) {
    options.signal.throwIfAborted();
    if (options.budget.exhausted()) return CHAT_STEPS_EXHAUSTED;
    const estimated = estimateTokens([options.system, toolSchemaText, ...messages.map((item) => item.content)]);
    const response = await callWithFallback(options.models, async (model, ref) => {
      let started = false;
      let receipt: TokenUsage | null = null;
      try {
        const value = await generateText({
          model: atGenerateBoundary(model, () => { started = true; }, (usage) => { receipt = usage; }),
          maxRetries: 0, system: options.system, messages, tools: sdkTools, abortSignal: options.signal,
          allowSystemInMessages: true, maxOutputTokens: options.maxOutputTokens(ref, estimated),
        });
        if (started) options.scope.enqueue(options.observer, { ref, purpose: 'request', status: 'success', usage: receipt });
        return value;
      } catch (error) {
        if (started) options.scope.enqueue(options.observer, { ref, purpose: 'request', status: cancelled(options.signal, error) ? 'cancelled' : 'error', usage: receipt });
        try { await options.onRequestError?.(ref, error); } catch { /* 诊断失败不改变模型错误 */ }
        throw error;
      }
    }, { ...options.resilience, signal: options.signal });
    // 每次模型调用后同样检查中止，避免中止后继续消费响应。
    options.signal.throwIfAborted();
    options.budget.recordStep();
    options.budget.recordTokens((response.value.usage.inputTokens ?? 0) + (response.value.usage.outputTokens ?? 0));
    messages.push(...response.value.responseMessages.filter((message) => message.role !== 'tool'));
    const calls = response.value.toolCalls;
    if (!calls.length) return response.value.text;
    const results: ToolResultPart[] = [];
    for (const call of calls) {
      options.signal.throwIfAborted();
      // 错误文本同样是工具结果，发给模型前必须逐字段脱敏。
      const fail = (text: string) => {
        const value = options.redactToolOutput(text);
        results.push({ type: 'tool-result', toolCallId: call.toolCallId, toolName: call.toolName, output: { type: 'error-text', value: typeof value === 'string' ? value : String(value) } });
      };
      const item = toolMap.get(call.toolName);
      if (!item) { fail(`未定义的查询工具：${call.toolName}`); continue; }
      const parsed = await item.input.safeParseAsync(call.input);
      if (!parsed.success) { fail(`工具参数不合法：${z.prettifyError(parsed.error)}`); continue; }
      if (toolTokens >= CHAT_TOOL_OUTPUT_TOKEN_LIMIT) { fail(CHAT_TOOL_OUTPUT_EXHAUSTED); continue; }
      const summary = summarizeInput(parsed.data);
      reportToolCall({ phase: 'start', name: item.name, category: item.category, summary, ok: false });
      try {
        const raw = await item.execute(parsed.data, { signal: options.signal });
        options.signal.throwIfAborted();
        const value = capResult(toJsonValue(options.redactToolOutput(toJsonValue(raw))));
        toolTokens += estimateTokens([value]);
        results.push({ type: 'tool-result', toolCallId: call.toolCallId, toolName: call.toolName, output: { type: 'json', value } });
        reportToolCall({ phase: 'end', name: item.name, category: item.category, summary, ok: true });
      } catch (error) {
        if (options.signal.aborted) throw error;
        const text = error instanceof Error ? error.message : String(error);
        fail(`工具执行失败：${text}`);
        reportToolCall({ phase: 'end', name: item.name, category: item.category, summary, ok: false });
      }
    }
    messages.push({ role: 'tool', content: results });
  }
}
