import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { ArtifactStore, contentHash } from '@crosscheck/core';
import type { CliArgs } from '../src/args';
import { reqsCommand } from '../src/reqs';
import { scriptedModel } from '../../agent/src/testing/scripted-model';

const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.map((root) => rm(root, { recursive: true, force: true }))); });

async function makeProject() {
  const root = await mkdtemp(path.join(os.tmpdir(), 'ckpt-reqs-')); roots.push(root);
  const home = path.join(root, 'user');
  await mkdir(path.join(home, '.crosscheck'), { recursive: true });
  await writeFile(path.join(home, '.crosscheck', 'config.yaml'), JSON.stringify({
    models: { extractor: 'mock:x', planner: 'mock:p', executor: 'mock:e', reviewer: 'mock:r' },
    providers: { mock: { type: 'openai', baseURL: 'https://example.invalid/v1', apiKey: 'fixture-key' } },
  }));
  await mkdir(path.join(root, 'docs'), { recursive: true });
  // 正文在第 2 行，与 CLAUSE 的 source.line 对齐
  await writeFile(path.join(root, 'docs', '需求.md'), '# 需求\n系统支持登录。');
  // requirementsDocs 属于项目配置（用户配置 schema 不含该字段）
  await new ArtifactStore(root).writeYaml('config.yaml', { requirementsDocs: ['docs/需求.md'] });
  return { root, home };
}

const argsOf = (root: string) => ({ command: 'reqs', project: root, topic: 'M' } as unknown as CliArgs);
const CLAUSE = [{ id: 'M-AC-1', text: '系统支持登录', source: { file: 'docs/需求.md', line: 2, excerpt: '系统支持登录。' }, status: 'active' }];
const topicHash = contentHash('M');
const checkpointId = `reqs:${topicHash}`;
// CheckpointStore 把 id 中的 ':' 写成 '_'；contentHash 自带 'sha256:'，两处都要替换。
const checkpointFile = `reqs_${topicHash.replaceAll(':', '_')}.json`;

it('reqs 中断后重跑从检查点续跑', async () => {
  const { root, home } = await makeProject();
  const first = scriptedModel([{ error: new Error('网络中断') }]);
  expect(await reqsCommand(argsOf(root), () => {}, { userConfigHome: home, resilience: { retries: 0, baseDelayMs: 0 }, modelOptions: { env: {}, factories: { openai: () => first } } })).toBe(2);
  // checkpointId 中的 ':' 在文件名中写成 '_'，记录体保留原始 id
  const saved = JSON.parse(await readFile(path.join(root, '.crosscheck', 'checkpoints', checkpointFile), 'utf8'));
  expect(saved).toMatchObject({ checkpointId, failure: { reason: 'model-error', detail: '网络中断' } });
});

it('reqs 续跑后写入条款草稿并清除检查点', async () => {
  const { root, home } = await makeProject();
  const first = scriptedModel([{ error: new Error('网络中断') }]);
  expect(await reqsCommand(argsOf(root), () => {}, { userConfigHome: home, resilience: { retries: 0, baseDelayMs: 0 }, modelOptions: { env: {}, factories: { openai: () => first } } })).toBe(2);
  const log: string[] = [];
  const second = scriptedModel([{ toolCalls: [{ name: 'finish', input: { modules: [{ module: 'M', clauses: CLAUSE }] } }] }]);
  expect(await reqsCommand(argsOf(root), (line) => log.push(line), { userConfigHome: home, resilience: { retries: 0, baseDelayMs: 0 }, modelOptions: { env: {}, factories: { openai: () => second } } })).toBe(0);
  expect(log.join('\n')).toMatch(/从上次中断处继续/);
  expect(JSON.stringify(second.doGenerateCalls[0]?.prompt)).toContain('上次运行在第');
  expect(await new ArtifactStore(root).readBytes('requirements/M.yaml')).toBeDefined();
});
