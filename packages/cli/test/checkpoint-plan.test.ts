import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { Approvals, ArtifactStore, ClauseSchema, PROFILE_SCHEMAS, TestCaseSchema, type ProfileFile } from '@crosscheck/core';
import type { CliArgs } from '../src/args';
import { planCommand } from '../src/plan';
import { scriptedModel } from '../../agent/src/testing/scripted-model';
import { PROFILE_FILES_CONTENT } from '../../tui/test/fixture';

const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.map((root) => rm(root, { recursive: true, force: true }))); });

/** 预置已确认的七份画像与 active 条款：plan 门禁要求画像全部确认、条款已确认且 active。 */
async function makeProject() {
  const root = await mkdtemp(path.join(os.tmpdir(), 'ckpt-plan-')); roots.push(root);
  const home = path.join(root, 'user');
  await mkdir(path.join(home, '.crosscheck'), { recursive: true });
  await writeFile(path.join(home, '.crosscheck', 'config.yaml'), JSON.stringify({ models: { extractor: 'mock:x', planner: 'mock:p', executor: 'mock:e', reviewer: 'mock:r' }, providers: { mock: { type: 'openai', baseURL: 'https://example.invalid/v1', apiKey: 'fixture-key' } } }));
  const artifacts = new ArtifactStore(root);
  await artifacts.writeYaml('config.yaml', {});
  for (const [name, value] of Object.entries(PROFILE_FILES_CONTENT)) await artifacts.writeYaml(`system/${name}`, value);
  // 经 schema 解析后再确认：审批签名针对解析后的载荷，与 loadClauses 读回的一致
  const clause = ClauseSchema.parse({ id: 'M-AC-1', text: '系统支持登录', source: { file: 'docs/需求.md', line: 1, excerpt: '系统支持登录。' }, status: 'active' });
  await artifacts.saveClauses('M', [clause]);
  const approvals = await Approvals.load(artifacts);
  for (const [name, value] of Object.entries(PROFILE_FILES_CONTENT)) {
    approvals.approve('profile', name as ProfileFile, PROFILE_SCHEMAS[name as ProfileFile].parse(value), '人工');
  }
  approvals.approve('clause', 'M-AC-1', clause, '人工');
  await approvals.save(artifacts);
  return { root, home };
}

const argsOf = (root: string) => ({ command: 'plan', project: root, modules: ['M'] } as unknown as CliArgs);
const CASE = TestCaseSchema.parse({ id: 'M-TC-1', covers: ['M-AC-1'], actor: 'guest', steps: ['POST /api/login'], expectations: [{ id: 'E1', text: '登录成功', evidence: ['network'] }] });

it('plan 中断后检查点保存 plan:M 与阶段指纹', async () => {
  const { root, home } = await makeProject();
  const first = scriptedModel([{ error: new Error('网络中断') }]);
  expect(await planCommand(argsOf(root), () => {}, { userConfigHome: home, resilience: { retries: 0, baseDelayMs: 0 }, modelOptions: { env: {}, factories: { openai: () => first } } })).toBe(2);
  // checkpointId 中的 ':' 在文件名中写成 '_'，记录体保留原始 id
  const saved = JSON.parse(await readFile(path.join(root, '.crosscheck', 'checkpoints', 'plan_M.json'), 'utf8'));
  expect(saved).toMatchObject({ checkpointId: 'plan:M', stage: 'plan', failure: { reason: 'model-error', detail: '网络中断' } });
  expect(Object.keys(saved.fingerprint).sort()).toEqual(['clauses', 'config', 'knownCases', 'models', 'profile', 'system']);
});

it('plan 续跑后写入用例草稿并清除检查点', async () => {
  const { root, home } = await makeProject();
  const deps = (model: ReturnType<typeof scriptedModel>) => ({ userConfigHome: home, resilience: { retries: 0, baseDelayMs: 0 }, modelOptions: { env: {}, factories: { openai: () => model } } });
  const first = scriptedModel([{ error: new Error('网络中断') }]);
  expect(await planCommand(argsOf(root), () => {}, deps(first))).toBe(2);
  const log: string[] = [];
  const second = scriptedModel([{ toolCalls: [{ name: 'finish', input: [CASE] }] }]);
  const code = await planCommand(argsOf(root), (line) => log.push(line), deps(second));
  expect(code).toBe(0);
  expect(log.join('\n')).toMatch(/从上次中断处继续/);
  // 回放：第二次请求包含续跑消息
  expect(JSON.stringify(second.doGenerateCalls[0]?.prompt)).toContain('上次运行在第');
  expect(await new ArtifactStore(root).readBytes('cases/M.yaml')).toBeDefined();
  expect(await readdir(path.join(root, '.crosscheck', 'checkpoints'))).toEqual([]);
});
