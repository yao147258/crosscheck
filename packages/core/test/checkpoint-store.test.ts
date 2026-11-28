import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ArtifactStore, CheckpointFileSchema, CheckpointStore } from '../src/index';

const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.map((root) => rm(root, { recursive: true, force: true }))); });

async function store(): Promise<CheckpointStore> {
  const root = await mkdtemp(path.join(os.tmpdir(), 'ckpt-store-')); roots.push(root);
  return new CheckpointStore(new ArtifactStore(root));
}

const record = () => ({
  version: 1 as const, time: '2026-11-28T00:00:00.000Z', checkpointId: 'notes-extract', stage: 'extract',
  fingerprint: { files: 'sha256:aaa', config: 'sha256:bbb' },
  failure: { reason: 'model-error', detail: '网络中断' },
  state: { steps: 2, budgetSnapshot: { steps: 2, tokens: 100, elapsedMs: 5000 }, messages: [{ role: 'user' as const, content: 'hi' }] },
});

describe('CheckpointStore', () => {
  it('save/load/clear 往返', async () => {
    const checkpoints = await store();
    await checkpoints.save(record());
    expect(await checkpoints.load('notes-extract')).toEqual(record());
    await checkpoints.clear('notes-extract');
    expect(await checkpoints.load('notes-extract')).toBeUndefined();
    expect(await checkpoints.load('不存在')).toBeUndefined();
  });

  it('损坏的检查点返回 undefined 不抛错', async () => {
    const checkpoints = await store();
    await checkpoints.save(record());
    const { writeFile } = await import('node:fs/promises');
    await writeFile(checkpoints['artifacts'].resolve('checkpoints/notes-extract.json'), '{ 损坏');
    expect(await checkpoints.load('notes-extract')).toBeUndefined();
  });

  it('schema 拒绝非法记录与非法角色', () => {
    expect(CheckpointFileSchema.safeParse({ ...record(), state: { ...record().state, steps: -1 } }).success).toBe(false);
    expect(CheckpointFileSchema.safeParse({ ...record(), state: { ...record().state, messages: [{ role: 'nope', content: 'x' }] } }).success).toBe(false);
    expect(CheckpointFileSchema.safeParse(record()).success).toBe(true);
  });

  it("id 中的 ':' 在文件名写成 '_'，记录体保留原始 id", async () => {
    const checkpoints = await store();
    const withColon = { ...record(), checkpointId: 'reqs:M' };
    await checkpoints.save(withColon);
    // Windows 文件名不允许 ':'，落盘为 reqs_M.json，记录体仍是 reqs:M
    const saved = JSON.parse((await checkpoints['artifacts'].readBytes('checkpoints/reqs_M.json'))!.toString('utf8'));
    expect(saved.checkpointId).toBe('reqs:M');
    expect(await checkpoints.load('reqs:M')).toEqual(withColon);
    await checkpoints.clear('reqs:M');
    expect(await checkpoints['artifacts'].readBytes('checkpoints/reqs_M.json')).toBeUndefined();
    expect(await checkpoints.load('reqs:M')).toBeUndefined();
  });
});
