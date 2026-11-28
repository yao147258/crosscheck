import { z } from 'zod';
import { describe, expect, it, vi } from 'vitest';
import { BudgetTracker } from '@crosscheck/core';
import { checkpointResumeMessage, defineTool, runAgent, type AgentCheckpointEvent, type RunAgentOptions } from '../src/index';
import { scriptedModel, type ScriptStep } from '../src/testing/scripted-model';

const Output = z.object({ answer: z.string() });
const echo = defineTool({ name: 'echo', category: 'profile', description: '原样返回', input: z.object({ x: z.number() }), execute: async (input: { x: number }) => ({ echoed: input.x }) });

function opts(steps: ScriptStep[], over: Partial<RunAgentOptions<z.infer<typeof Output>>> = {}) {
  const model = scriptedModel(steps);
  return {
    model,
    options: {
      stage: 'execute', models: [{ ref: 'mock:primary', model }], system: '你是测试员',
      messages: [{ role: 'user' as const, content: '开始' }], tools: [echo], output: Output,
      budget: new BudgetTracker({ steps: 10, tokens: 1_000_000, minutes: 10 }),
      resilience: { retries: 0, sleep: async () => {} },
      ...over,
    } satisfies RunAgentOptions<z.infer<typeof Output>>,
  };
}

describe('runAgent 检查点钩子', () => {
  it('model-error 时保存轨迹与预算快照', async () => {
    const saved: AgentCheckpointEvent[] = [];
    const cleared: number[] = [];
    const { options } = opts([{ toolCalls: [{ name: 'echo', input: { x: 1 } }] }, { error: new Error('503') }], {
      checkpoint: { save: async (event) => { saved.push(event); }, clear: async () => { cleared.push(1); } },
    });
    const result = await runAgent(options);
    expect(result.status).toBe('blocked');
    expect(saved).toHaveLength(1);
    expect(saved[0]).toMatchObject({ reason: 'model-error', detail: '503', steps: 1 });
    expect(saved[0]!.messages.some((m) => m.role === 'tool')).toBe(true);
    expect(saved[0]!.budgetSnapshot).toMatchObject({ steps: 1 });
    expect(cleared).toHaveLength(0);
  });

  it('done 时清除检查点，不再保存', async () => {
    const saved: AgentCheckpointEvent[] = [];
    let cleared = 0;
    const finish = { toolCalls: [{ name: 'finish', input: { answer: 'ok' } }] };
    const { options } = opts([finish, { error: new Error('取消') }] as ScriptStep[], {
      checkpoint: { save: async (event) => { saved.push(event); }, clear: async () => { cleared++; } },
    });
    await runAgent(options);
    expect(saved).toHaveLength(0);
    expect(cleared).toBe(1);
  });

  it('interrupted 时保存检查点', async () => {
    const saved: AgentCheckpointEvent[] = [];
    const ac = new AbortController();
    const loop = { toolCalls: [{ name: 'echo', input: { x: 1 } }] };
    const { options } = opts([loop, loop], {
      signal: ac.signal, onContextPrepared: () => ac.abort(),
      checkpoint: { save: async (event) => { saved.push(event); }, clear: async () => {} },
    });
    expect(await runAgent(options)).toMatchObject({ status: 'blocked', reason: 'interrupted' });
    expect(saved).toHaveLength(1);
    expect(saved[0]).toMatchObject({ reason: 'interrupted', detail: '执行被中断' });
    expect(saved[0]!.messages.some((m) => m.role === 'user')).toBe(true);
  });

  it('budget 耗尽时保存检查点', async () => {
    const saved: AgentCheckpointEvent[] = [];
    let cleared = 0;
    const loop = { toolCalls: [{ name: 'echo', input: { x: 1 } }] };
    const { options } = opts([loop, loop], {
      budget: new BudgetTracker({ steps: 2, tokens: 1_000_000, minutes: 10 }),
      checkpoint: { save: async (event) => { saved.push(event); }, clear: async () => { cleared++; } },
    });
    expect(await runAgent(options)).toMatchObject({ status: 'blocked', reason: 'budget', steps: 2 });
    expect(saved).toHaveLength(1);
    expect(saved[0]).toMatchObject({ reason: 'budget', steps: 2 });
    expect(saved[0]!.budgetSnapshot).toMatchObject({ steps: 2 });
    expect(cleared).toBe(0);
  });

  it('reported 与 invalid-output 不保存', async () => {
    const saved: AgentCheckpointEvent[] = [];
    const blocked = { toolCalls: [{ name: 'report_blocked', input: { reason: '缺少权限' } }] };
    const { options } = opts([blocked], { checkpoint: { save: async (event) => { saved.push(event); }, clear: async () => {} } });
    expect((await runAgent(options)).status).toBe('blocked');
    expect(saved).toHaveLength(0);
  });

  it('checkpointResumeMessage 生成续跑消息', () => {
    expect(checkpointResumeMessage(3, '网络中断')).toEqual({ role: 'user', content: '上次运行在第 3 轮因 网络中断 中断，从中断处继续；已有的工具结果仍适用，不必重复读取。' });
  });
});
