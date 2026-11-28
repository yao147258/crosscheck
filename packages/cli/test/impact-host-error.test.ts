import * as fs from 'node:fs/promises';
import { afterEach, expect, it, vi } from 'vitest';
import type { ImpactReport } from '@crosscheck/core';
import { cliMain } from '../src/main';
import { cleanupImpactRepos, impactPut as put, impactRepo as repo } from './impact-test-helper';

// spy 模式：默认透传原实现，仅对 opendir 注入宿主故障。
vi.mock('node:fs/promises', { spy: true });

afterEach(async () => {
  vi.restoreAllMocks();
  await cleanupImpactRepos();
});

it('需求文档目录宿主读取故障按宿主错误退出三', async () => {
  const { root, git } = await repo();
  await put(root, '.crosscheck/config.yaml', 'requirementsDocs: [docs/]');
  await put(root, 'docs/a.md', '甲');
  git('add', '.'); git('commit', '-m', '初始');
  const original = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
  vi.mocked(fs.opendir).mockImplementation(((path: Parameters<typeof fs.opendir>[0], options?: Parameters<typeof fs.opendir>[1]) =>
    String(path).replaceAll('\\', '/').endsWith('/docs')
      ? Promise.reject(Object.assign(new Error('宿主故障'), { code: 'EACCES' }))
      : (original.opendir as typeof fs.opendir)(path, options)) as typeof fs.opendir);
  const lines: string[] = [];
  const dependencies = Object.defineProperty({}, 'modelOptions', { get() { throw new Error('不能加载模型'); } });
  const code = await cliMain(['impact', '--project', root, '--json'], { log: (s) => lines.push(s), dependencies });
  expect(code).toBe(3);
  const report = JSON.parse(lines[0]!) as ImpactReport;
  expect(report.diagnostics).toEqual([{ code: 'host-error', message: '宿主读取失败，无法完成分析' }]);
});
