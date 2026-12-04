import { BudgetTracker, type Step } from '@crosscheck/core';
import { defineTool, grantTools, type AgentTool, type ModelAttempt, type ToolCategory } from '@crosscheck/agent';
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { scriptedModel, type ScriptStep } from '../../agent/src/testing/scripted-model';
import { REPAIR_SYSTEM, RepairOutcomeSchema, runRepairEpisode, type RepairEpisodeOptions } from '../src/index';

const mk = (name: string, category: ToolCategory): AgentTool =>
  defineTool({ name, category, description: name, input: z.object({}), execute: async () => null });

const failedStep: Step = { kind: 'click', locator: { strategy: 'css', value: '#submit' } };

function repairOptions(steps: ScriptStep[], extra: Partial<RepairEpisodeOptions> = {}): RepairEpisodeOptions {
  return {
    models: [{ ref: 'mock:a', model: scriptedModel(steps) }],
    budget: new BudgetTracker({ steps: 20, tokens: 100000, minutes: 10 }),
    resilience: { retries: 0 },
    tools: [],
    evidencePresenter: async () => [],
    failed: { stepIndex: 2, step: failedStep, error: '元素未找到：#submit' },
    baseURL: 'http://localhost:3000',
    ...extra,
  };
}

describe('受限修复回合', () => {
  it('模型提交 recovered 后回合正常结束并返回结构化结果', async () => {
    const model = scriptedModel([{ toolCalls: [{ name: 'finish', input: { outcome: 'recovered', note: '等待后元素出现' } }] }]);
    const r = await runRepairEpisode(repairOptions([], { models: [{ ref: 'mock:a', model }] }));
    expect(r).toMatchObject({ status: 'done', output: { outcome: 'recovered', note: '等待后元素出现' } });
    // 系统提示使用 REPAIR_SYSTEM，用户消息携带失败步骤上下文
    const prompt = model.doGenerateCalls[0]?.prompt ?? [];
    expect(prompt[0]).toMatchObject({ role: 'system', content: REPAIR_SYSTEM });
    const user = JSON.stringify(prompt.find((m) => m.role === 'user'));
    expect(user).toContain('failedStepIndex');
    expect(user).toContain('元素未找到');
    expect(user).toContain('http://localhost:3000');
  });

  it('模型尝试输出判定字段被 schema 拒绝', async () => {
    // strictObject 拒绝多余字段；连续三次不合格走 blocked(invalid-output) 路径
    expect(RepairOutcomeSchema.safeParse({ outcome: 'recovered', note: 'x', verdict: 'PASS' }).success).toBe(false);
    const invalid = { toolCalls: [{ name: 'finish', input: { outcome: 'recovered', note: 'x', verdict: 'PASS' } }] };
    const model = scriptedModel([invalid, invalid, invalid]);
    const r = await runRepairEpisode(repairOptions([], { models: [{ ref: 'mock:a', model }] }));
    expect(r).toMatchObject({ status: 'blocked', reason: 'invalid-output', steps: 3 });
    expect(model.doGenerateCalls).toHaveLength(3);
  });

  it('工具授予不含 db 与 requirements', async () => {
    const tools = [
      mk('browser_action', 'browser'), mk('http_request', 'http'), mk('profile_search', 'profile'),
      mk('db_query', 'db'), mk('requirements_search', 'requirements'),
    ];
    const { granted, denied } = grantTools('repair', tools);
    expect(granted.map((t) => t.name).sort()).toEqual(['browser_action', 'http_request', 'profile_search']);
    expect(denied.map((t) => t.name)).toEqual(expect.arrayContaining(['db_query', 'requirements_search']));
    // 端到端佐证：repair 回合内模型调用 db 工具被拒绝，工具本体不执行
    const dbExecute = vi.fn(async () => null);
    const dbTool: AgentTool = { ...mk('db_query', 'db'), execute: dbExecute };
    const model = scriptedModel([
      { toolCalls: [{ name: 'db_query', input: {} }] },
      { toolCalls: [{ name: 'finish', input: { outcome: 'give-up', note: '无法恢复' } }] },
    ]);
    const r = await runRepairEpisode(repairOptions([], { models: [{ ref: 'mock:a', model }], tools: [dbTool] }));
    expect(r).toMatchObject({ status: 'done', output: { outcome: 'give-up' } });
    expect(dbExecute).not.toHaveBeenCalled();
    expect(JSON.stringify(r.messages)).toContain('未授予');
  });

  it('give-up 时不抛错，返回 give-up 结果', async () => {
    const r = await runRepairEpisode(repairOptions([{ toolCalls: [{ name: 'finish', input: { outcome: 'give-up', note: '定位器全部失败' } }] }]));
    expect(r).toMatchObject({ status: 'done', output: { outcome: 'give-up', note: '定位器全部失败' } });
  });

  it('note 为空字符串被校验拒绝', async () => {
    const r = await runRepairEpisode(repairOptions([
      { toolCalls: [{ name: 'finish', input: { outcome: 'recovered', note: '' } }] },
      { toolCalls: [{ name: 'finish', input: { outcome: 'recovered', note: '' } }] },
      { toolCalls: [{ name: 'finish', input: { outcome: 'recovered', note: '' } }] },
    ]));
    expect(r).toMatchObject({ status: 'blocked', reason: 'invalid-output' });
  });

  it('透传的 onModelAttempt 在每次模型调用终结时被调用', async () => {
    const onModelAttempt = vi.fn(async (_attempt: ModelAttempt) => {});
    const onToolCall = vi.fn(async () => {});
    const model = scriptedModel([{ toolCalls: [{ name: 'finish', input: { outcome: 'recovered', note: '已恢复' } }] }]);
    const r = await runRepairEpisode(repairOptions([], { models: [{ ref: 'mock:a', model }], onModelAttempt, onToolCall }));
    expect(r.status).toBe('done');
    expect(onModelAttempt).toHaveBeenCalled();
    expect(onModelAttempt.mock.calls[0]![0]).toMatchObject({ ref: 'mock:a', status: 'success' });
  });
});
