import { BudgetTracker } from '@crosscheck/core';
import type { AgentCheckpointEvent } from '@crosscheck/agent';
import { describe, expect, it } from 'vitest';
import { scriptedModel, type ScriptStep } from '../../agent/src/testing/scripted-model';
import { BASE_SYSTEM, EXISTING_SYSTEM, extractRequirements } from '../src/index';

// finish 输入需通过 modulesForDocuments(documents) 校验：
// 摘录必须从指定行内开始并与原文一致，status 以 ClauseSchema 为准（active/unclear/removed）。
const clauseOutput: ScriptStep[] = [{
  toolCalls: [{
    name: 'finish',
    input: { modules: [{ module: 'M', clauses: [{ id: 'M-AC-1', text: '支持登录', source: { file: '需求.md', line: 2, excerpt: '支持登录' }, status: 'active' }] }] },
  }],
}];

const options = (model: ReturnType<typeof scriptedModel>, over: Record<string, unknown> = {}) => ({
  documents: [{ file: '需求.md', text: '# 需求\n支持登录' }],
  models: [{ ref: 'mock:m', model }],
  budget: new BudgetTracker({ steps: 10, tokens: 100_000, minutes: 5 }),
  resilience: { retries: 0, sleep: async () => {} } as const,
  ...over,
});

describe('extractRequirements 检查点透传', () => {
  it('system 常量可导出；blocked 保存、resumeMessages 替换首条消息', async () => {
    expect(BASE_SYSTEM).toContain('条款草稿');
    expect(EXISTING_SYSTEM).toContain('existingModules');
    const saved: unknown[] = [];
    const failing = scriptedModel([{ error: new Error('断网') }]);
    expect((await extractRequirements(options(failing, {
      checkpoint: { save: async (event: AgentCheckpointEvent) => { saved.push(event); }, clear: async () => {} },
    }))).status).toBe('blocked');
    expect(saved).toHaveLength(1);
    const replay = scriptedModel(clauseOutput);
    const result = await extractRequirements(options(replay, {
      resumeMessages: [{ role: 'user', content: '续跑' }],
    }));
    expect(result.status).toBe('done');
    expect(JSON.stringify(replay.doGenerateCalls[0]?.prompt)).toContain('续跑');
  });
});
