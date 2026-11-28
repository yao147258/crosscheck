import { rm, symlink } from 'node:fs/promises';
import path from 'node:path';
import { afterEach, expect, it } from 'vitest';
import type { ImpactReport } from '@crosscheck/core';
import { cliMain } from '../src/main';
import { cleanupImpactRepos, impactPut as put, impactRepo as repo } from './impact-test-helper';

afterEach(cleanupImpactRepos);

async function analyze(root: string) {
  const lines: string[] = [];
  // 访问模型配置即抛错，确保 impact 完全不走模型路径。
  const dependencies = Object.defineProperty({}, 'modelOptions', { get() { throw new Error('不能加载模型'); } });
  const code = await cliMain(['impact', '--project', root, '--json'], { log: (s) => lines.push(s), dependencies });
  return { code, report: JSON.parse(lines[0]!) as ImpactReport };
}
const documentChanges = (report: ImpactReport) =>
  Object.fromEntries(report.changes.filter((change) => change.key.startsWith('document:')).map((change) => [change.key, change.kind]));
// 断言 complete 为真（即零诊断）的用例需要齐备的工件：笔记与七画像。
const minimalProfiles: Record<string, unknown> = {
  'environments.yaml': { version: 1, environments: {} }, 'auth.yaml': { version: 1, actors: { guest: { kind: 'anonymous' } } },
  'api-catalog.yaml': { version: 1, operations: {} }, 'pages.yaml': { version: 1, pages: {} },
  'data-model.yaml': { version: 1, queries: {} }, 'fixtures.yaml': { version: 1, fixtures: {} }, 'guardrails.yaml': { allowedHosts: ['localhost'] },
};
async function seedArtifacts(root: string) {
  await put(root, '.crosscheck/notes.md', '# 笔记\n');
  for (const [name, value] of Object.entries(minimalProfiles)) await put(root, `.crosscheck/system/${name}`, JSON.stringify(value));
}

it('config 目录写法：目录内新增、修改、删除 .md 都被识别，非 .md 被忽略', async () => {
  const { root, git } = await repo();
  await put(root, '.crosscheck/config.yaml', 'requirementsDocs: [docs/]');
  await put(root, 'docs/a.md', '甲'); await put(root, 'docs/sub/b.md', '乙'); await put(root, 'docs/sub/ignored.txt', '忽略');
  git('add', '.'); git('commit', '-m', '初始');
  await put(root, 'docs/sub/b.md', '乙改'); await put(root, 'docs/c.md', '丙'); git('add', 'docs/c.md');
  await rm(path.join(root, 'docs', 'a.md'));
  expect(documentChanges((await analyze(root)).report)).toEqual({
    'document:docs/sub/b.md': 'modified', 'document:docs/c.md': 'added', 'document:docs/a.md': 'deleted',
  });
});

it('config 为空时使用笔记的需求文档小节', async () => {
  const { root, git } = await repo();
  await put(root, '.crosscheck/config.yaml', 'requirementsDocs: []');
  await put(root, '.crosscheck/notes.md', '# 笔记\n\n## 需求文档\n\n- `docs/` 需求\n');
  await put(root, 'docs/a.md', '甲');
  git('add', '.'); git('commit', '-m', '初始');
  await put(root, 'docs/a.md', '甲改');
  expect(documentChanges((await analyze(root)).report)).toEqual({ 'document:docs/a.md': 'modified' });
});

it('基线中目录尚不存在时不报错，当前新增的文档识别为 added', async () => {
  const { root, git } = await repo();
  await put(root, '.crosscheck/config.yaml', 'requirementsDocs: [docs/]');
  git('add', '.'); git('commit', '-m', '初始');
  await put(root, 'docs/x.md', '新'); git('add', 'docs/x.md');
  expect(documentChanges((await analyze(root)).report)).toEqual({ 'document:docs/x.md': 'added' });
});

it('目录内文档变化会波及以它为来源的条款', async () => {
  const { root, git } = await repo();
  await put(root, '.crosscheck/config.yaml', 'requirementsDocs: [docs/]');
  await put(root, 'docs/sub/b.md', '乙');
  await put(root, '.crosscheck/requirements/M.yaml', JSON.stringify([{ id: 'M-AC-1', text: '条款', source: { file: 'docs/sub/b.md', line: 1, excerpt: '乙' } }]));
  git('add', '.'); git('commit', '-m', '初始');
  await put(root, 'docs/sub/b.md', '乙改');
  const { report } = await analyze(root);
  expect(report.impacts.map((impact) => impact.key)).toContain('clause:M-AC-1');
});

it('文档目录里有符号链接时给出展开不完整诊断并退出二', async () => {
  const { root, git } = await repo();
  await put(root, '.crosscheck/config.yaml', 'requirementsDocs: [docs/]');
  await put(root, 'docs/a.md', '甲');
  await symlink(path.join(root, 'docs'), path.join(root, 'docs', 'link'), 'junction');
  git('add', '.'); git('commit', '-m', '初始');
  const { code, report } = await analyze(root);
  expect(code).toBe(2);
  expect(report.complete).toBe(false);
  expect(report.diagnostics.some((d) => d.code === 'doc-dir-incomplete' && d.side === 'current')).toBe(true);
});

it('文档目录超过单目录条目上限被截断时给出诊断，不把截断当无影响', async () => {
  const { root, git } = await repo();
  await put(root, '.crosscheck/config.yaml', 'requirementsDocs: [docs/]');
  await put(root, 'docs/a.md', '甲');
  await Promise.all(Array.from({ length: 5001 }, (_, i) => put(root, `docs/filler-${i}.txt`, '占位')));
  git('add', '.'); git('commit', '-m', '初始');
  const { code, report } = await analyze(root);
  expect(code).toBe(2);
  expect(report.diagnostics.some((d) => d.code === 'doc-dir-incomplete' && d.side === 'current')).toBe(true);
}, 60000);

it('配置目录大小写与磁盘不一致时校正大小写，不误报 added', async () => {
  const { root, git } = await repo();
  await put(root, '.crosscheck/config.yaml', 'requirementsDocs: [Docs/]');
  await put(root, 'docs/a.md', '甲');
  await seedArtifacts(root);
  git('add', '.'); git('commit', '-m', '初始');
  const { code, report } = await analyze(root);
  expect(code).toBe(0);
  expect(report.complete).toBe(true);
  expect(documentChanges(report)).toEqual({});
});

it('两侧目录条目都展开为空时给出诊断', async () => {
  const { root, git } = await repo();
  await put(root, '.crosscheck/config.yaml', 'requirementsDocs: [dcos/]');
  git('add', '.'); git('commit', '-m', '初始');
  const { code, report } = await analyze(root);
  expect(code).toBe(2);
  expect(report.changes).toEqual([]);
  expect(report.diagnostics.filter((d) => d.code === 'doc-dir-empty').map((d) => d.side).sort()).toEqual(['base', 'current']);
});

it('目录只在一侧登记或只在一侧为空时不诊断', async () => {
  const { root, git } = await repo();
  await put(root, '.crosscheck/config.yaml', 'requirementsDocs: [docs/]');
  await seedArtifacts(root);
  git('add', '.'); git('commit', '-m', '初始');
  await put(root, 'docs/x.md', '新'); git('add', 'docs/x.md');
  const { code, report } = await analyze(root);
  expect(code).toBe(0);
  expect(report.diagnostics.some((d) => d.code === 'doc-dir-empty')).toBe(false);
});

it('两个目录合计超过 100 个文件时给出诊断并停止展开', async () => {
  const { root, git } = await repo();
  await put(root, '.crosscheck/config.yaml', 'requirementsDocs: [d1/, d2/]');
  await Promise.all([
    ...Array.from({ length: 60 }, (_, i) => put(root, `d1/a-${i}.md`, '一')),
    ...Array.from({ length: 60 }, (_, i) => put(root, `d2/b-${i}.md`, '二')),
  ]);
  git('add', '.'); git('commit', '-m', '初始');
  const { code, report } = await analyze(root);
  expect(code).toBe(2);
  expect(report.diagnostics.some((d) => d.code === 'doc-file-limit' && d.side === 'base')).toBe(true);
  expect(report.diagnostics.some((d) => d.code === 'doc-file-limit' && d.side === 'current')).toBe(true);
});

it('单目录恰好 100 个文件时不诊断', async () => {
  const { root, git } = await repo();
  await put(root, '.crosscheck/config.yaml', 'requirementsDocs: [d1/]');
  await Promise.all(Array.from({ length: 100 }, (_, i) => put(root, `d1/a-${i}.md`, '一')));
  await seedArtifacts(root);
  git('add', '.'); git('commit', '-m', '初始');
  const { code, report } = await analyze(root);
  expect(code).toBe(0);
  expect(report.complete).toBe(true);
});

it('单目录超过 100 个文件时报 doc-file-limit 而不是受限输入', async () => {
  const { root, git } = await repo();
  await put(root, '.crosscheck/config.yaml', 'requirementsDocs: [docs/]');
  await Promise.all(Array.from({ length: 101 }, (_, i) => put(root, `docs/a-${i}.md`, '一')));
  await seedArtifacts(root);
  git('add', '.'); git('commit', '-m', '初始');
  const { code, report } = await analyze(root);
  expect(code).toBe(2);
  expect(report.diagnostics.filter((d) => d.code === 'doc-file-limit').map((d) => d.side).sort()).toEqual(['base', 'current']);
  expect(report.diagnostics.some((d) => d.code === 'restricted-input')).toBe(false);
});

it('工作区删除整个文档目录时识别为 deleted，不误报展开不完整', async () => {
  const { root, git } = await repo();
  await put(root, '.crosscheck/config.yaml', 'requirementsDocs: [docs/]');
  await put(root, 'docs/a.md', '甲'); await put(root, 'docs/b.md', '乙');
  await seedArtifacts(root);
  git('add', '.'); git('commit', '-m', '初始');
  await rm(path.join(root, 'docs'), { recursive: true });
  const { code, report } = await analyze(root);
  expect(code).toBe(0);
  expect(report.complete).toBe(true);
  expect(documentChanges(report)).toEqual({ 'document:docs/a.md': 'deleted', 'document:docs/b.md': 'deleted' });
  expect(report.diagnostics.some((d) => d.code === 'doc-dir-incomplete')).toBe(false);
});

it('配置显式文件大小写与磁盘不一致时同样校正', async () => {
  const { root, git } = await repo();
  await put(root, '.crosscheck/config.yaml', 'requirementsDocs: [Docs/a.md]');
  await put(root, 'docs/a.md', '甲');
  await seedArtifacts(root);
  git('add', '.'); git('commit', '-m', '初始');
  const { code, report } = await analyze(root);
  expect(code).toBe(0);
  expect(report.complete).toBe(true);
  expect(documentChanges(report)).toEqual({});
});

it('清单来自笔记时，笔记变化也提醒需求文档范围', async () => {
  const { root, git } = await repo();
  await seedArtifacts(root);
  await put(root, '.crosscheck/config.yaml', 'requirementsDocs: []');
  await put(root, '.crosscheck/notes.md', '# 笔记\n\n## 需求文档\n\n- `docs/` 需求\n');
  await put(root, 'docs/a.md', '甲');
  git('add', '.'); git('commit', '-m', '初始');
  await put(root, '.crosscheck/notes.md', '# 笔记更新\n\n## 需求文档\n\n- `docs/` 需求\n');
  const { report } = await analyze(root);
  expect(report.advisories).toContain('需求文档范围发生变化，请复核条款范围。');
});

it('config 提供清单时，笔记变化不提醒需求文档范围', async () => {
  const { root, git } = await repo();
  await seedArtifacts(root);
  await put(root, '.crosscheck/config.yaml', 'requirementsDocs: [docs/a.md]');
  await put(root, '.crosscheck/notes.md', '# 笔记');
  await put(root, 'docs/a.md', '甲');
  git('add', '.'); git('commit', '-m', '初始');
  await put(root, '.crosscheck/notes.md', '# 笔记更新');
  const { report } = await analyze(root);
  expect(report.advisories).not.toContain('需求文档范围发生变化，请复核条款范围。');
});
