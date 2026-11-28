import { readFile, readdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { Approvals, ArtifactStore, PROFILE_SCHEMAS, type ProfileFile } from '@crosscheck/core';
import type { CliArgs } from '../src/args';
import { profileCommand } from '../src/profile';
import { scriptedModel } from '../../agent/src/testing/scripted-model';
import { PROFILE_FILES_CONTENT, cleanupProjects, createProject } from '../../tui/test/fixture';

afterEach(async () => { await cleanupProjects(); });

const argsOf = (root: string) => ({ command: 'profile', project: root } as CliArgs);

/** 预置已确认笔记，并确认除 environments.yaml 外的六份画像：合成阶段只剩这一个待生成步骤。 */
async function approveContext(root: string) {
  const artifacts = new ArtifactStore(root);
  const notes = '# 项目笔记';
  await artifacts.writeBytes('notes.md', Buffer.from(notes));
  const approvals = await Approvals.load(artifacts);
  approvals.approve('notes', 'project', notes, '人工');
  for (const [name, value] of Object.entries(PROFILE_FILES_CONTENT)) {
    if (name === 'environments.yaml') continue;
    approvals.approve('profile', name as ProfileFile, PROFILE_SCHEMAS[name as ProfileFile].parse(value), 'auto');
  }
  await approvals.save(artifacts);
}

it('profile 探索阶段中断后重跑从检查点续跑', async () => {
  const { root, userHome } = await createProject();
  await writeFile(path.join(root, 'README.md'), '# 示例项目\n');
  await approveContext(root);
  const first = scriptedModel([{ toolCalls: [{ name: 'read_file', input: { path: 'README.md' } }] }, { error: new Error('网络中断') }]);
  expect(await profileCommand(argsOf(root), () => {}, { userConfigHome: userHome, resilience: { retries: 0 }, modelOptions: { env: {}, factories: { openai: () => first } } })).toBe(2);
  const saved = JSON.parse(await readFile(path.join(root, '.crosscheck', 'checkpoints', 'profile-explore.json'), 'utf8'));
  expect(saved.state.steps).toBe(1);

  const log: string[] = [];
  const second = scriptedModel([{ toolCalls: [{ name: 'finish', input: { findings: [] } }] }]);
  expect(await profileCommand(argsOf(root), (line) => log.push(line), { userConfigHome: userHome, resilience: { retries: 0 }, modelOptions: { env: {}, factories: { openai: () => second } } })).toBe(2);
  // 探索续跑成功后检查点已清除并进入画像合成；合成唯一待生成步骤模型脚本耗尽失败退出 2
  expect(log.join('\n')).toMatch(/从上次中断处继续（已完成 1 轮）/);
  expect(await readdir(path.join(root, '.crosscheck', 'checkpoints'))).toEqual(['profile-synthesize_environments.yaml.json']);
});

it('已确认画像变化时合成检查点失效并从头开始', async () => {
  const { root, userHome } = await createProject();
  await writeFile(path.join(root, 'README.md'), '# 示例项目\n');
  await approveContext(root);
  const deps = (model: ReturnType<typeof scriptedModel>) => ({ userConfigHome: userHome, resilience: { retries: 0 }, modelOptions: { env: {}, factories: { openai: () => model } } });
  // 第一轮：探索完成后进入合成，environments.yaml 步骤中断，留下合成检查点
  const first = scriptedModel([
    { toolCalls: [{ name: 'read_file', input: { path: 'README.md' } }] },
    { toolCalls: [{ name: 'finish', input: { findings: [] } }] },
    { error: new Error('网络中断') },
  ]);
  expect(await profileCommand(argsOf(root), () => {}, deps(first))).toBe(2);
  expect(await readdir(path.join(root, '.crosscheck', 'checkpoints'))).toEqual(['profile-synthesize_environments.yaml.json']);

  // 修改已确认画像 auth.yaml 并重新确认：合成回放首条消息内嵌的 existing 已变化
  const artifacts = new ArtifactStore(root);
  const auth = { version: 1, actors: { guest: { kind: 'anonymous' }, ops: { kind: 'anonymous' } } };
  await artifacts.writeYaml('system/auth.yaml', auth);
  const approvals = await Approvals.load(artifacts);
  approvals.approve('profile', 'auth.yaml', PROFILE_SCHEMAS['auth.yaml'].parse(auth), '人工');
  await approvals.save(artifacts);

  const log: string[] = [];
  const second = scriptedModel([
    { toolCalls: [{ name: 'finish', input: { findings: [] } }] },
    { toolCalls: [{ name: 'finish', input: { 'environments.yaml': PROFILE_FILES_CONTENT['environments.yaml'] } }] },
  ]);
  expect(await profileCommand(argsOf(root), (line) => log.push(line), deps(second))).toBe(0);
  expect(log.join('\n')).toContain('检查点失效');
  expect(log.join('\n')).toContain('existing 已变化');
  // 合成步骤从头开始：不回放旧轨迹
  expect(JSON.stringify(second.doGenerateCalls[1]?.prompt)).not.toContain('上次运行在第');
});
