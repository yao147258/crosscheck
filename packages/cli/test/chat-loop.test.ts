import { expect, it } from 'vitest';
import { defineTool } from '@crosscheck/agent';
import { BudgetTracker } from '@crosscheck/core';
import { createUsageObservationScope, withProgress, type ModelCandidate, type ToolCallDisplay, type UsageAttempt } from '@crosscheck/models';
import { z } from 'zod';
import { scriptedModel } from '../../agent/src/testing/scripted-model';
import {
  CHAT_MAX_STEPS, CHAT_STEPS_EXHAUSTED, CHAT_TOOL_OUTPUT_TOKEN_LIMIT, CHAT_TOOL_RESULT_MAX_CHARS, redactStrings, runChatLoop, type ChatLoopOptions,
} from '../src/chat-loop';

const candidate = (model: ReturnType<typeof scriptedModel>): ModelCandidate => ({ ref: 'mock:planner', model, contextWindow: 128_000 });

function options(model: ReturnType<typeof scriptedModel>, tools: ChatLoopOptions['tools'], overrides: Partial<ChatLoopOptions> = {}): ChatLoopOptions {
  const scope = createUsageObservationScope();
  return {
    models: [candidate(model)], system: '你是只读助手', messages: [{ role: 'user', content: '问题' }], tools,
    budget: new BudgetTracker({ steps: CHAT_MAX_STEPS, tokens: null, minutes: null }), signal: new AbortController().signal,
    observer: () => {}, scope, maxOutputTokens: () => 1024, redactToolOutput: (value) => value,
    ...overrides,
  };
}

const demoTool = defineTool({ name: 'demo_query', category: 'project', description: '演示查询', input: z.object({ value: z.number() }), execute: async (input) => ({ doubled: input.value * 2 }) });

/** 取下一次请求中第一条工具结果的 json 输出值。 */
function firstToolOutput(prompt: unknown): unknown {
  const messages = prompt as Array<{ role: string; content: unknown }>;
  const toolMessage = messages.find((item) => item.role === 'tool');
  const parts = toolMessage!.content as Array<{ type: string; output: { type: string; value: unknown } }>;
  return parts.find((part) => part.type === 'tool-result')!.output.value;
}

it('先执行工具再返回文本，工具事件按 start/end 上报', async () => {
  const model = scriptedModel([{ toolCalls: [{ name: 'demo_query', input: { value: 21 } }] }, { text: '最终回答' }]);
  const events: ToolCallDisplay[] = [];
  const result = await withProgress(Object.assign((text: string) => { void text; }, { toolCall: (event: ToolCallDisplay) => { events.push(event); } }), () => runChatLoop(options(model, [demoTool])));
  expect(result).toBe('最终回答');
  expect(model.doGenerateCalls).toHaveLength(2);
  expect(JSON.stringify(model.doGenerateCalls[1]!.prompt)).toContain('"doubled":42');
  expect(events).toEqual([
    { phase: 'start', name: 'demo_query', category: 'project', summary: 'value=21', ok: false },
    { phase: 'end', name: 'demo_query', category: 'project', summary: 'value=21', ok: true },
  ]);
});

it('未知工具与非法参数作为工具错误返回，循环继续', async () => {
  const model = scriptedModel([
    { toolCalls: [{ name: 'missing_tool', input: {} }, { name: 'demo_query', input: { value: 'x' } }] },
    { text: '已说明' },
  ]);
  const result = await runChatLoop(options(model, [demoTool]));
  expect(result).toBe('已说明');
  const prompt = JSON.stringify(model.doGenerateCalls[1]!.prompt);
  expect(prompt).toContain('未定义的查询工具');
  expect(prompt).toContain('工具参数不合法');
});

it('工具执行异常返回错误文本继续回答', async () => {
  const failing = defineTool({ name: 'demo_query', category: 'project', description: '失败工具', input: z.object({}), execute: async () => { throw new Error('磁盘读取失败'); } });
  const model = scriptedModel([{ toolCalls: [{ name: 'demo_query', input: {} }] }, { text: '失败后回答' }]);
  const result = await runChatLoop(options(model, [failing]));
  expect(result).toBe('失败后回答');
  expect(JSON.stringify(model.doGenerateCalls[1]!.prompt)).toContain('工具执行失败：磁盘读取失败');
});

it('工具结果逐字段脱敏后才发给模型', async () => {
  const leaking = defineTool({ name: 'demo_query', category: 'project', description: '返回秘密', input: z.object({}), execute: async () => ({ note: 'secret-value', nested: ['secret-value'] }) });
  const model = scriptedModel([{ toolCalls: [{ name: 'demo_query', input: {} }] }, { text: '已脱敏' }]);
  await runChatLoop(options(model, [leaking], { redactToolOutput: (value) => redactStrings(value, (text) => text.replaceAll('secret-value', '[已脱敏]')) }));
  const prompt = JSON.stringify(model.doGenerateCalls[1]!.prompt);
  expect(prompt).not.toContain('secret-value');
  expect(prompt).toContain('[已脱敏]');
});

it('工具异常信息脱敏后才发给模型', async () => {
  const failing = defineTool({ name: 'demo_query', category: 'project', description: '带密失败', input: z.object({}), execute: async () => { throw new Error('连接失败：secret-value'); } });
  const model = scriptedModel([{ toolCalls: [{ name: 'demo_query', input: {} }] }, { text: '已脱敏' }]);
  await runChatLoop(options(model, [failing], { redactToolOutput: (value) => redactStrings(value, (text) => text.replaceAll('secret-value', '[已脱敏]')) }));
  const prompt = JSON.stringify(model.doGenerateCalls[1]!.prompt);
  expect(prompt).not.toContain('secret-value');
  expect(prompt).toContain('[已脱敏]');
});

it('超长工具结果按 12,000 字符上限截断且保持脱敏', async () => {
  const big = `secret-value${'长'.repeat(CHAT_TOOL_RESULT_MAX_CHARS + 500)}`;
  const huge = defineTool({ name: 'demo_query', category: 'project', description: '大结果', input: z.object({}), execute: async () => ({ note: big }) });
  const model = scriptedModel([{ toolCalls: [{ name: 'demo_query', input: {} }] }, { text: '已完成' }]);
  await runChatLoop(options(model, [huge], { redactToolOutput: (value) => redactStrings(value, (text) => text.replaceAll('secret-value', '[已脱敏]')) }));
  const serialized = JSON.stringify(firstToolOutput(model.doGenerateCalls[1]!.prompt));
  expect(serialized.length).toBeLessThanOrEqual(CHAT_TOOL_RESULT_MAX_CHARS);
  expect(serialized).not.toContain('secret-value');
  expect(serialized).toContain('[已脱敏]');
  expect(serialized).toContain('truncated');
});

it('达到 60 步上限时返回固定提示且不再调用模型', async () => {
  const steps = Array.from({ length: CHAT_MAX_STEPS + 1 }, () => ({ toolCalls: [{ name: 'demo_query', input: { value: 1 } }] }));
  const model = scriptedModel(steps);
  const result = await runChatLoop(options(model, [demoTool]));
  expect(result).toBe(CHAT_STEPS_EXHAUSTED);
  expect(model.doGenerateCalls).toHaveLength(CHAT_MAX_STEPS);
});

it('累计工具输出达到上限后，后续工具调用直接返回上限提示', async () => {
  const big = '长'.repeat(CHAT_TOOL_OUTPUT_TOKEN_LIMIT + 10);
  const huge = defineTool({ name: 'demo_query', category: 'project', description: '大结果', input: z.object({}), execute: async () => ({ text: big }) });
  // 单条结果先被截到 12,000 字符，一轮两次调用达不到上限；同一轮 5 次调用才能累计触发。
  const model = scriptedModel([{ toolCalls: Array.from({ length: 5 }, () => ({ name: 'demo_query', input: {} })) }, { text: '基于已有信息' }]);
  const result = await runChatLoop(options(model, [huge]));
  expect(result).toBe('基于已有信息');
  const prompt = JSON.stringify(model.doGenerateCalls[1]!.prompt);
  expect(prompt.match(/本轮工具数据量已达上限/g)).toHaveLength(1);
});

it('每步模型调用分别记录用量事件', async () => {
  const attempts: UsageAttempt[] = [];
  const scope = createUsageObservationScope();
  const model = scriptedModel([{ toolCalls: [{ name: 'demo_query', input: { value: 1 } }] }, { text: '完成' }]);
  const result = await runChatLoop(options(model, [demoTool], { observer: (attempt) => { attempts.push(attempt); }, scope }));
  await scope.flush();
  expect(result).toBe('完成');
  expect(attempts).toEqual([
    expect.objectContaining({ ref: 'mock:planner', purpose: 'request', status: 'success' }),
    expect.objectContaining({ ref: 'mock:planner', purpose: 'request', status: 'success' }),
  ]);
});

it('工具执行期间取消会原样传播中止错误', async () => {
  const controller = new AbortController();
  const waiting = defineTool({ name: 'demo_query', category: 'project', description: '等待取消', input: z.object({}), execute: async () => {
    controller.abort(new Error('用户取消'));
    return { ok: false };
  } });
  const model = scriptedModel([{ toolCalls: [{ name: 'demo_query', input: {} }] }, { text: '不应到达' }]);
  await expect(runChatLoop(options(model, [waiting], { signal: controller.signal }))).rejects.toThrow('用户取消');
});
