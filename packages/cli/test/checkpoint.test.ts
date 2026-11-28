import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ArtifactStore, CheckpointStore } from '@crosscheck/core';
import { loadStageCheckpoint, stageCheckpointHooks } from '../src/checkpoint';

const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.map((root) => rm(root, { recursive: true, force: true }))); });

async function context(over: Record<string, unknown> = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'ckpt-cli-')); roots.push(root);
  const store = new CheckpointStore(new ArtifactStore(root));
  const log: string[] = [];
  const ctx = { store, id: 'notes-extract', stage: 'extract', fingerprint: async () => ({ files: 'sha256:same', config: 'sha256:same' }), log: (line: string) => log.push(line), ...over };
  return { root, store, ctx, log };
}

const savedState = { steps: 2, budgetSnapshot: { steps: 2, tokens: 100, elapsedMs: 5000 }, messages: [{ role: 'user' as const, content: '开始' }] };

describe('loadStageCheckpoint / stageCheckpointHooks', () => {
  it('无检查点返回 undefined 且不计算指纹', async () => {
    let computed = 0;
    const { ctx } = await context({ fingerprint: () => { computed++; return {}; } });
    expect(await loadStageCheckpoint(ctx)).toBeUndefined();
    expect(computed).toBe(0);
  });

  it('指纹匹配时返回回放消息与预算快照', async () => {
    const { store, ctx } = await context();
    await store.save({ version: 1, time: '2026-11-28T00:00:00.000Z', checkpointId: 'notes-extract', stage: 'extract', fingerprint: { files: 'sha256:same', config: 'sha256:same' }, failure: { reason: 'model-error', detail: '断网' }, state: savedState });
    const resume = await loadStageCheckpoint(ctx);
    expect(resume?.budgetSnapshot).toEqual(savedState.budgetSnapshot);
    expect(resume?.messages).toEqual([...savedState.messages, { role: 'user', content: '上次运行在第 2 轮因 断网 中断，从中断处继续；已有的工具结果仍适用，不必重复读取。' }]);
  });

  it('指纹不匹配时清除并说明变化项', async () => {
    const { store, ctx, log } = await context({ fingerprint: async () => ({ files: 'sha256:same', config: 'sha256:changed' }) });
    await store.save({ version: 1, time: '2026-11-28T00:00:00.000Z', checkpointId: 'notes-extract', stage: 'extract', fingerprint: { files: 'sha256:same', config: 'sha256:same' }, failure: { reason: 'model-error', detail: '断网' }, state: savedState });
    expect(await loadStageCheckpoint(ctx)).toBeUndefined();
    expect(log.join('\n')).toMatch(/config 已变化/);
    expect(await store.load('notes-extract')).toBeUndefined();
  });

  it('指纹不匹配且清理失败时记日志并从头开始', async () => {
    const { store, ctx, log } = await context({ fingerprint: async () => ({ files: 'sha256:same', config: 'sha256:changed' }) });
    await store.save({ version: 1, time: '2026-11-28T00:00:00.000Z', checkpointId: 'notes-extract', stage: 'extract', fingerprint: { files: 'sha256:same', config: 'sha256:same' }, failure: { reason: 'model-error', detail: '断网' }, state: savedState });
    const failing = { load: (id: string, onCorrupt?: (id: string) => void) => store.load(id, onCorrupt), save: store.save.bind(store), clear: async () => { throw new Error('清理失败'); } } as unknown as CheckpointStore;
    expect(await loadStageCheckpoint({ ...ctx, store: failing })).toBeUndefined();
    expect(log.join('\n')).toMatch(/检查点清理失败，从头开始/);
  });

  it('损坏的检查点记日志并忽略', async () => {
    const { root, store, ctx, log } = await context();
    await store.save({ version: 1, time: '2026-11-28T00:00:00.000Z', checkpointId: 'notes-extract', stage: 'extract', fingerprint: { files: 'sha256:same', config: 'sha256:same' }, failure: { reason: 'model-error', detail: '断网' }, state: savedState });
    const { writeFile } = await import('node:fs/promises');
    await writeFile(path.join(root, '.crosscheck', 'checkpoints', 'notes-extract.json'), '{ 损坏');
    expect(await loadStageCheckpoint(ctx)).toBeUndefined();
    expect(log.join('\n')).toMatch(/检查点 notes-extract 损坏，忽略/);
  });

  it('hooks 保存完整记录、done 清除；保存失败只记日志', async () => {
    const { store, ctx } = await context();
    const hooks = stageCheckpointHooks(ctx);
    await hooks.save({ reason: 'interrupted', detail: '用户中断', ...savedState });
    const saved = await store.load('notes-extract');
    expect(saved).toMatchObject({ version: 1, checkpointId: 'notes-extract', stage: 'extract', fingerprint: { files: 'sha256:same', config: 'sha256:same' }, failure: { reason: 'interrupted', detail: '用户中断' } });
    await hooks.clear();
    expect(await store.load('notes-extract')).toBeUndefined();
    const broken = stageCheckpointHooks({ ...ctx, store: new CheckpointStore(new ArtifactStore(path.join(ctx.store === undefined ? '.' : '.', '不存在-拒绝写入'))) });
    // 保存失败不得抛出：日志记录后继续
    await expect(broken.save({ reason: 'model-error', detail: 'x', ...savedState })).resolves.toBeUndefined();
  });
});
