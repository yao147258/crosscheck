import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { Approvals, ArtifactStore, type Clause } from '@crosscheck/core';
import { buildExistingModulesSummary } from '../src/reqs-context';

const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))); });
const clause = (id: string, text: string): Clause => ({ id, text, source: { file: 'req.md', line: 1, excerpt: text }, status: 'active', notes: '' });

it('已确认条款优先并截断单条正文', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'reqs-ctx-')); roots.push(root);
  const artifacts = new ArtifactStore(root);
  const draft = clause('登录-AC-1', '未确认正文');
  const approved = clause('登录-AC-2', '一二三四五六');
  await artifacts.saveClauses('登录', [draft, approved]);
  const approvals = Approvals.empty();
  approvals.approve('clause', approved.id, approved, '人工');
  const summary = await buildExistingModulesSummary(artifacts, approvals, { clauseText: 4, moduleBytes: 32 * 1024, totalBytes: 128 * 1024 });
  expect(summary.modules[0]!.clauses.map((c) => c.id)).toEqual(['登录-AC-2', '登录-AC-1']);
  expect(summary.modules[0]!.clauses[0]).toMatchObject({ text: '一二三四', approved: true });
  expect(summary.truncated).toBe(false);
});

it('超过单模块上限时保留模块名与计数并报告省略', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'reqs-ctx-')); roots.push(root);
  const artifacts = new ArtifactStore(root);
  await artifacts.saveClauses('登录', [clause('登录-AC-1', '正文'), clause('登录-AC-2', '正文')]);
  const summary = await buildExistingModulesSummary(artifacts, Approvals.empty(), { clauseText: 200, moduleBytes: 1, totalBytes: 128 * 1024 });
  expect(summary.modules[0]).toMatchObject({ module: '登录', clauseCount: 2, clauses: [], truncated: true, omittedClauses: 2 });
  expect(summary.omittedClauses).toBe(2);
});

it('超过全局上限时继续保留后续模块名或报告省略模块', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'reqs-ctx-')); roots.push(root);
  const artifacts = new ArtifactStore(root);
  await artifacts.saveClauses('A', [clause('A-AC-1', '正文')]);
  await artifacts.saveClauses('B', [clause('B-AC-1', '正文')]);
  const summary = await buildExistingModulesSummary(artifacts, Approvals.empty(), { clauseText: 200, moduleBytes: 32 * 1024, totalBytes: 1 });
  expect(summary.truncated).toBe(true);
  expect(summary.omittedModules).toBe(2);
  expect(summary.modules).toEqual([]);
});
