import { describe, expect, it } from 'vitest';
import { PROFILE_FILES, BudgetTracker } from '@crosscheck/core';
import type { AgentCheckpointEvent, RunAgentCheckpoint } from '@crosscheck/agent';
import { exploreProject, synthesizeNotes, synthesizeProfile } from '../src/index';
import { scriptedModel } from '../../agent/src/testing/scripted-model';

const notesOutput = (markdown: string) => [{ toolCalls: [{ name: 'finish', input: { markdown } }] }];

const base = (model: ReturnType<typeof scriptedModel>) => ({
  projectRoot: '.', files: [], diagnostics: [],
  models: [{ ref: 'mock:m', model }], budget: () => new BudgetTracker({ steps: 10, tokens: 100_000, minutes: 5 }),
  resilience: { retries: 0, sleep: async () => {} },
});

// 各画像文件的合法空值，依据 packages/core/src/schema/profile.ts 与 guardrails.ts
const PROFILE_EMPTY = {
  'environments.yaml': { version: 1, environments: {} },
  'auth.yaml': { version: 1, actors: {} },
  'api-catalog.yaml': { version: 1, operations: {} },
  'pages.yaml': { version: 1, pages: {} },
  'data-model.yaml': { version: 1, queries: {} },
  'fixtures.yaml': { version: 1, fixtures: {} },
  'guardrails.yaml': { allowedHosts: ['localhost:3000'] },
};

describe('discovery 包装透传检查点', () => {
  it('synthesizeNotes：blocked 保存、resumeMessages 替换首条消息、done 清除', async () => {
    const events: AgentCheckpointEvent[] = [];
    const checkpoint: RunAgentCheckpoint = { save: async (e) => { events.push(e); }, clear: async () => {} };
    const failing = scriptedModel([{ error: new Error('断网') }]);
    expect((await synthesizeNotes({ ...base(failing), checkpoint })).status).toBe('failed');
    expect(events).toHaveLength(1);
    expect(events[0]!.reason).toBe('model-error');

    const replay = scriptedModel(notesOutput('# 笔记'));
    const result = await synthesizeNotes({ ...base(replay), checkpoint, resumeMessages: [{ role: 'user', content: '续跑' }] });
    expect(result.status).toBe('done');
    const prompt = JSON.stringify(replay.doGenerateCalls[0]?.prompt);
    expect(prompt).toContain('续跑');
    expect(prompt).not.toContain('overview');
  });

  it('exploreProject：同样透传保存与回放', async () => {
    const events: AgentCheckpointEvent[] = [];
    const checkpoint: RunAgentCheckpoint = { save: async (e) => { events.push(e); }, clear: async () => {} };
    const failing = scriptedModel([{ error: new Error('断网') }]);
    expect((await exploreProject({ ...base(failing), facts: [], checkpoint })).status).toBe('failed');
    expect(events).toHaveLength(1);
    const replay = scriptedModel([{ toolCalls: [{ name: 'finish', input: { findings: [] } }] }]);
    const result = await exploreProject({ ...base(replay), facts: [], checkpoint, resumeMessages: [{ role: 'user', content: '续跑' }] });
    expect(result.status).toBe('done');
    expect(JSON.stringify(replay.doGenerateCalls[0]?.prompt)).toContain('续跑');
  });

  it('synthesizeProfile：按步骤 files 请求检查点', async () => {
    const requested: string[][] = [];
    const outputs = Object.fromEntries(PROFILE_FILES.map((name) => [name, PROFILE_EMPTY[name]]));
    const stepOutput = (files: string[]) => [{ toolCalls: [{ name: 'finish', input: Object.fromEntries(files.map((f) => [f, outputs[f]])) }] }];
    const model = scriptedModel([
      ...stepOutput(['environments.yaml']), ...stepOutput(['auth.yaml']),
      ...stepOutput(['api-catalog.yaml', 'pages.yaml']), ...stepOutput(['data-model.yaml', 'fixtures.yaml']),
      ...stepOutput(['guardrails.yaml']),
    ]);
    const result = await synthesizeProfile({
      facts: [], existing: {}, models: [{ ref: 'mock:m', model }], budget: () => new BudgetTracker({ steps: 50, tokens: 1_000_000, minutes: 10 }),
      resilience: { retries: 0, sleep: async () => {} },
      checkpointForStep: async (files) => { requested.push(files); return undefined; },
    });
    expect(result.steps.every((s) => s.status === 'generated')).toBe(true);
    expect(requested).toEqual([['environments.yaml'], ['auth.yaml'], ['api-catalog.yaml', 'pages.yaml'], ['data-model.yaml', 'fixtures.yaml'], ['guardrails.yaml']]);
  });
});
