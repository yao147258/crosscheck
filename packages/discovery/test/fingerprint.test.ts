import { mkdtemp, rm, writeFile, mkdir, symlink } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { contentHash } from '@crosscheck/core';
import { projectFileFingerprints } from '../src/index';

const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.map((root) => rm(root, { recursive: true, force: true }))); });

describe('projectFileFingerprints', () => {
  it('按路径排序输出内容哈希；文件内容变化则哈希变化', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'fp-')); roots.push(root);
    await writeFile(path.join(root, 'b.md'), 'B');
    await mkdir(path.join(root, 'sub'));
    await writeFile(path.join(root, 'sub', 'a.ts'), 'const a = 1;');
    const first = await projectFileFingerprints(root, [{ path: 'b.md', bytes: 1 }, { path: 'sub/a.ts', bytes: 13 }]);
    expect(first.map((f) => f.path)).toEqual(['b.md', 'sub/a.ts']);
    expect(first[0]).toMatchObject({ path: 'b.md', bytes: 1 });
    expect(first[0]!.hash).toMatch(/^[\da-f]{64}$/);
    await writeFile(path.join(root, 'b.md'), 'B2');
    const second = await projectFileFingerprints(root, [{ path: 'b.md', bytes: 2 }, { path: 'sub/a.ts', bytes: 13 }]);
    expect(contentHash(second)).not.toBe(contentHash(first));
  });

  it('符号链接与不可读文件跳过，不抛错', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'fp-')); roots.push(root);
    await writeFile(path.join(root, 'ok.md'), 'ok');
    try { await symlink(path.join(root, 'ok.md'), path.join(root, 'link.md')); } catch { /* Windows 无权限时忽略 */ }
    const list = await projectFileFingerprints(root, [{ path: 'ok.md', bytes: 2 }, { path: 'link.md', bytes: 2 }, { path: 'missing.md', bytes: 0 }]);
    expect(list.map((f) => f.path)).toEqual(['ok.md']);
  });
});
