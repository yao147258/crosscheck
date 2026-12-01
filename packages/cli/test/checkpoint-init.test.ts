import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { Approvals, ArtifactStore, PROFILE_SCHEMAS, type ProfileFile } from '@crosscheck/core';
import type { CliArgs } from '../src/args';
import { initCommand } from '../src/init';
import { scriptedModel } from '../../agent/src/testing/scripted-model';
import { PROFILE_FILES_CONTENT } from '../../tui/test/fixture';

const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.map((root) => rm(root, { recursive: true, force: true }))); });

/** 预置七份已确认画像：init 的画像阶段无需调用模型即可完成，测试聚焦笔记阶段的检查点续跑。 */
async function approveProfiles(root: string) {
  const artifacts = new ArtifactStore(root);
  for (const [name, value] of Object.entries(PROFILE_FILES_CONTENT)) await artifacts.writeYaml(`system/${name}`, value);
  const approvals = await Approvals.load(artifacts);
  for (const [name, value] of Object.entries(PROFILE_FILES_CONTENT)) {
    approvals.approve('profile', name as ProfileFile, PROFILE_SCHEMAS[name as ProfileFile].parse(value), 'auto');
  }
  await approvals.save(artifacts);
}

async function makeProject() {
  const root = await mkdtemp(path.join(os.tmpdir(), 'ckpt-init-')); roots.push(root);
  const home = path.join(root, 'user');
  await mkdir(path.join(home, '.crosscheck'), { recursive: true });
  await writeFile(path.join(home, '.crosscheck', 'config.yaml'), JSON.stringify({ models: { extractor: 'mock:x', planner: 'mock:p', executor: 'mock:e', reviewer: 'mock:r' }, providers: { mock: { type: 'openai', baseURL: 'https://example.invalid/v1', apiKey: 'fixture-key' } } }));
  await writeFile(path.join(root, 'README.md'), '# 示例项目\n');
  await approveProfiles(root);
  return { root, home };
}

const argsOf = (root: string) => ({ command: 'init', project: root } as CliArgs);
const NOTES = '# 项目笔记\n\n## 需求文档\n\n未发现';

it('init 笔记阶段中断后重跑从检查点续跑并清除', async () => {
  const { root, home } = await makeProject();
  const first = scriptedModel([{ toolCalls: [{ name: 'list_dir', input: {} }] }, { error: new Error('网络中断') }]);
  const deps = { userConfigHome: home, resilience: { retries: 0 }, modelOptions: { env: {}, factories: { openai: () => first } } };
  expect(await initCommand(argsOf(root), () => {}, deps)).toBe(2);
  const saved = JSON.parse(await readFile(path.join(root, '.crosscheck', 'checkpoints', 'notes-extract.json'), 'utf8'));
  expect(saved).toMatchObject({ version: 1, checkpointId: 'notes-extract', stage: 'extract', failure: { reason: 'model-error', detail: '网络中断' } });
  expect(saved.state.steps).toBe(1);
  expect(saved.fingerprint.files).toMatch(/^sha256:/);

  const second = scriptedModel([{ toolCalls: [{ name: 'finish', input: { markdown: NOTES } }] }]);
  const log: string[] = [];
  expect(await initCommand(argsOf(root), (line) => log.push(line), { userConfigHome: home, modelOptions: { env: {}, factories: { openai: () => second } } })).toBe(0);
  expect(log.join('\n')).toMatch(/从上次中断处继续（已完成 1 轮）/);
  // 回放：第二次请求包含上次的 list_dir 工具调用结果与续跑消息
  const prompt = JSON.stringify(second.doGenerateCalls[0]?.prompt);
  expect(prompt).toContain('list_dir');
  expect(prompt).toContain('上次运行在第 1 轮');
  expect(await readdir(path.join(root, '.crosscheck', 'checkpoints'))).toEqual([]);
});

it('现场变化时检查点失效并从头开始', async () => {
  const { root, home } = await makeProject();
  const first = scriptedModel([{ toolCalls: [{ name: 'list_dir', input: {} }] }, { error: new Error('网络中断') }]);
  expect(await initCommand(argsOf(root), () => {}, { userConfigHome: home, resilience: { retries: 0 }, modelOptions: { env: {}, factories: { openai: () => first } } })).toBe(2);
  await writeFile(path.join(root, 'README.md'), '# 修改后的项目\n');
  const log: string[] = [];
  const second = scriptedModel([{ toolCalls: [{ name: 'list_dir', input: {} }] }, { toolCalls: [{ name: 'finish', input: { markdown: NOTES } }] }]);
  expect(await initCommand(argsOf(root), (line) => log.push(line), { userConfigHome: home, modelOptions: { env: {}, factories: { openai: () => second } } })).toBe(0);
  expect(log.join('\n')).toMatch(/检查点失效（files 已变化）/);
  expect(JSON.stringify(second.doGenerateCalls[0]?.prompt)).not.toContain('上次运行在第');
});

it('--refresh 下旧笔记变化时检查点失效并从头开始', async () => {
  const { root, home } = await makeProject();
  const artifacts = new ArtifactStore(root);
  await artifacts.writeBytes('notes.md', Buffer.from(NOTES));
  const args = { command: 'init', project: root, refresh: true } as CliArgs;
  const first = scriptedModel([{ toolCalls: [{ name: 'list_dir', input: {} }] }, { error: new Error('网络中断') }]);
  expect(await initCommand(args, () => {}, { userConfigHome: home, resilience: { retries: 0 }, modelOptions: { env: {}, factories: { openai: () => first } } })).toBe(2);
  const saved = JSON.parse(await readFile(path.join(root, '.crosscheck', 'checkpoints', 'notes-extract.json'), 'utf8'));
  // 回放首条消息内嵌旧笔记：指纹必须覆盖它
  expect(saved.fingerprint.previous).toMatch(/^sha256:/);
  await artifacts.writeBytes('notes.md', Buffer.from('# 项目笔记 v2\n\n## 需求文档\n\n未发现'));
  const log: string[] = [];
  const second = scriptedModel([{ toolCalls: [{ name: 'list_dir', input: {} }] }, { toolCalls: [{ name: 'finish', input: { markdown: NOTES } }] }]);
  expect(await initCommand(args, (line) => log.push(line), { userConfigHome: home, resilience: { retries: 0 }, modelOptions: { env: {}, factories: { openai: () => second } } })).toBe(0);
  expect(log.join('\n')).toMatch(/检查点失效（previous 已变化）/);
  expect(JSON.stringify(second.doGenerateCalls[0]?.prompt)).not.toContain('上次运行在第');
});

it('init 笔记阶段失败经宿主询问重试成功', async () => {
  const { root, home } = await makeProject();
  const model = scriptedModel([{ error: new Error('上游过载') }, { toolCalls: [{ name: 'finish', input: { markdown: NOTES } }] }]);
  const asks: Array<{ title: string; reason: string; detail: string }> = [];
  const deps = { userConfigHome: home, resilience: { retries: 0 }, modelOptions: { env: {}, factories: { openai: () => model } },
    failurePrompt: async (info: { title: string; reason: string; detail: string }) => { asks.push(info); return 'retry' as const; } };
  expect(await initCommand(argsOf(root), () => {}, deps)).toBe(0);
  expect(asks).toEqual([{ title: '项目笔记生成', reason: 'model-error', detail: '上游过载' }]);
  expect(model.doGenerateCalls).toHaveLength(2);
  // 重试从检查点恢复：第二次请求带续跑消息
  expect(JSON.stringify(model.doGenerateCalls[1]!.prompt)).toContain('上次运行在第 0 轮');
  expect(await readdir(path.join(root, '.crosscheck', 'checkpoints'))).toEqual([]);
});
