import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { Approvals, ArtifactStore, ClauseSchema, TestCaseSchema, loadProfile } from '@crosscheck/core';
import { scriptedModel, type ScriptStep } from '../../agent/src/testing/scripted-model';
import { cliMain as realCliMain } from '../src/main';
import { projectUsageLocation, readUsage } from '@crosscheck/models';
const cliMain: typeof realCliMain = (argv, options = {}) => {
  const index = argv.indexOf('--project');
  return realCliMain(argv, { ...options, dependencies: { ...options.dependencies, userConfigHome: index >= 0 ? path.join(argv[index + 1]!, 'user') : undefined } });
};

vi.mock('node:fs/promises', { spy: true });

const roots: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  // 模块被 vi.mock(spy) 自动监听时 restoreAllMocks 不会清掉 lstat 的伪实现，需显式重置，避免泄漏到后续用例
  vi.mocked(fs.lstat).mockReset();
  vi.mocked(fs.mkdir).mockReset();
  vi.mocked(fs.opendir).mockReset();
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});
const finish = (input: unknown): ScriptStep => ({ toolCalls: [{ name: 'finish', input }] });
const reqsOutput = (module: string, clauses: unknown[]) => ({ modules: [{ module, clauses }] });
const doc = '用户可以下单\n订单列表按时间倒序\n';
const c1 = ClauseSchema.parse({ id: 'M-AC-1', text: '用户可以下单', source: { file: 'docs/需求.md', line: 1, excerpt: '用户可以下单' } });
const c2 = ClauseSchema.parse({ id: 'M-AC-2', text: '订单列表倒序', source: { file: 'docs/需求.md', line: 2, excerpt: '订单列表按时间倒序' } });
const case1 = TestCaseSchema.parse({ id: 'M-TC-1', covers: ['M-AC-1'], fixtures: [], actor: 'guest', steps: ['下单'], expectations: [{ id: 'E1', text: '返回订单号', evidence: ['network'] }] });
const PROFILE = {
  'environments.yaml': { version: 1, environments: { local: { baseURL: 'http://localhost:3000', healthcheck: 'http://localhost:3000/health', reset: null } } },
  'auth.yaml': { version: 1, actors: { guest: { kind: 'anonymous' } } },
  'api-catalog.yaml': { version: 1, operations: {} }, 'pages.yaml': { version: 1, pages: {} },
  'data-model.yaml': { version: 1, queries: {} }, 'fixtures.yaml': { version: 1, fixtures: {} },
  'guardrails.yaml': { allowedHosts: ['localhost:3000'] },
};

async function tempRoot() {
  const root = await mkdtemp(path.join(os.tmpdir(), 'cli-rp-'));
  roots.push(root);
  return root;
}
async function project(docs: string[] = ['docs/需求.md']) {
  const root = await tempRoot();
  const artifacts = new ArtifactStore(root);
  await mkdir(path.join(root, 'user', '.crosscheck'), { recursive: true });
  await writeFile(path.join(root, 'user', '.crosscheck', 'config.yaml'), JSON.stringify({ models: { extractor: 'mock:x', planner: 'mock:p', executor: 'mock:e', reviewer: 'mock:r' }, providers: { mock: { type: 'openai', baseURL: 'https://example.invalid/v1', apiKey: 'fixture-key' } } }));
  await artifacts.writeYaml('config.yaml', { requirementsDocs: docs });
  await mkdir(path.join(root, 'docs'));
  await writeFile(path.join(root, 'docs/需求.md'), doc);
  return { root, artifacts };
}
const deps = (model: ReturnType<typeof scriptedModel>) => ({ modelOptions: { env: {}, factories: { openai: () => model } }, resilience: { retries: 0, baseDelayMs: 0 } });
async function approveProfile(artifacts: ArtifactStore, approvals: Approvals) {
  for (const [name, value] of Object.entries(PROFILE)) await artifacts.writeYaml(`system/${name}`, value);
  for (const [name, value] of Object.entries(await loadProfile(artifacts))) approvals.approve('profile', name, value, '人工');
}
async function plannableProject() {
  const projectState = await project();
  const approvals = Approvals.empty();
  await approveProfile(projectState.artifacts, approvals);
  await projectState.artifacts.saveClauses('M', [c1, c2]);
  approvals.approve('clause', c1.id, c1, '人工');
  await approvals.save(projectState.artifacts);
  return { ...projectState, approvals };
}
function userMessage(model: ReturnType<typeof scriptedModel>) {
  const message = model.doGenerateCalls[0]!.prompt.find((entry) => entry.role === 'user')!;
  return JSON.parse((message.content as Array<{ type: string; text: string }>).find((part) => part.type === 'text')!.text);
}

it('reqs 初次写草稿且不写确认记录，重跑仅保留真正已确认条款', async () => {
  const { root, artifacts } = await project();
  const first = scriptedModel([finish(reqsOutput('M', [c1, c2]))]);
  expect(await cliMain(['reqs', 'M', '--project', root], { log: () => {}, dependencies: deps(first) })).toBe(0);
  expect(await artifacts.loadClauses('M')).toEqual([c1, c2]);
  expect(await artifacts.readBytes('approvals.json')).toBeUndefined();
  expect(userMessage(first).existingModules).toBeUndefined();

  const approvals = Approvals.empty();
  approvals.approve('clause', c1.id, c1, '人工');
  approvals.approve('clause', c2.id, c2, '人工');
  await approvals.save(artifacts);
  await artifacts.saveClauses('M', [c1, { ...c2, text: '失效确认不应作为 known' }, { ...c1, id: 'M-AC-9', text: '旧草稿应被替换' }]);
  const approvalBytes = await artifacts.readBytes('approvals.json');
  const replacement = { ...c2, text: '订单列表按时间倒序排列' };
  const second = scriptedModel([finish(reqsOutput('M', [replacement]))]);
  const out: string[] = [];
  expect(await cliMain(['reqs', 'M', '--project', root], { log: (s) => out.push(s), dependencies: deps(second) })).toBe(0);
  expect(await artifacts.loadClauses('M')).toEqual([c1, replacement]);
  expect(userMessage(second).existingModules).toMatchObject({ modules: [{ module: 'M', clauseCount: 3 }] });
  expect(userMessage(second).existingModules.modules[0].clauses[0]).toMatchObject({ id: c1.id, approved: true });
  expect(userMessage(second).documents).toEqual([{ file: 'docs/需求.md', text: doc }]);
  expect(await artifacts.readBytes('approvals.json')).toEqual(approvalBytes);
  expect(out.join('\n')).toContain('保留已确认 1 条');
});

it('reqs 写入多个模块并保留未出现的已有模块', async () => {
  const { root, artifacts } = await project();
  const old = ClauseSchema.parse({ id: '旧-AC-1', text: '旧条款', source: { file: 'docs/需求.md', line: 1, excerpt: '用户可以下单' } });
  await artifacts.saveClauses('旧', [old]);
  const login = ClauseSchema.parse({ id: '登录-AC-1', text: '用户可以下单', source: { file: 'docs/需求.md', line: 1, excerpt: '用户可以下单' } });
  const order = ClauseSchema.parse({ id: '订单-AC-1', text: '订单列表倒序', source: { file: 'docs/需求.md', line: 2, excerpt: '订单列表按时间倒序' } });
  const model = scriptedModel([finish({ modules: [{ module: '登录', clauses: [login] }, { module: '订单', clauses: [order] }], suggestedRetire: ['旧', '不存在'] })]);
  const logs: string[] = [];
  expect(await cliMain(['reqs', '--project', root], { log: (line) => logs.push(line), dependencies: deps(model) })).toBe(0);
  expect(await artifacts.loadClauses('登录')).toEqual([login]);
  expect(await artifacts.loadClauses('订单')).toEqual([order]);
  expect(await artifacts.loadClauses('旧')).toEqual([old]);
  expect(logs.join('\n')).toContain('模块 旧 未出现在本次提取中，已保留');
  expect(logs.join('\n')).toContain('模型建议停用模块 旧');
  expect(logs.join('\n')).toContain('模型建议停用未知模块 不存在，已忽略');
});

it('reqs 空结果不写文件并以 0 退出', async () => {
  const { root, artifacts } = await project();
  const model = scriptedModel([finish({ modules: [] })]);
  const logs: string[] = [];
  expect(await cliMain(['reqs', '登录', '--project', root], { log: (line) => logs.push(line), dependencies: deps(model) })).toBe(0);
  expect(await artifacts.listModules('requirements')).toEqual([]);
  expect(logs.join('\n')).toContain('未提取到相关条款');
});

it('中文模块名贯通条款提取与用例生成', async () => {
  const { root, artifacts } = await project();
  const zhClause = ClauseSchema.parse({ id: '登录-AC-1', text: '用户可以下单', source: { file: 'docs/需求.md', line: 1, excerpt: '用户可以下单' } });
  const extractor = scriptedModel([finish(reqsOutput('登录', [zhClause]))]);
  expect(await cliMain(['reqs', '登录', '--project', root], { log: () => {}, dependencies: deps(extractor) })).toBe(0);
  expect(await artifacts.loadClauses('登录')).toEqual([zhClause]);
  expect(await artifacts.listModules('requirements')).toEqual(['登录']);

  const approvals = Approvals.empty();
  await approveProfile(artifacts, approvals);
  approvals.approve('clause', zhClause.id, zhClause, '人工');
  await approvals.save(artifacts);

  const zhCase = TestCaseSchema.parse({ id: '登录-TC-1', covers: ['登录-AC-1'], fixtures: [], actor: 'guest', steps: ['下单'], expectations: [{ id: 'E1', text: '返回订单号', evidence: ['network'] }] });
  const planner = scriptedModel([finish([zhCase])]);
  expect(await cliMain(['plan', '登录', '--project', root], { log: () => {}, dependencies: deps(planner) })).toBe(0);
  expect(await artifacts.loadCases('登录')).toEqual([zhCase]);
});

it.each([['reqs', 'extractor'], ['plan', 'planner']] as const)('%s 每次实际请求仅记一次并归入 %s', async (command, role) => {
  const { root } = await plannableProject();
  const model = scriptedModel([finish(command === 'reqs' ? reqsOutput('M', [c2]) : [case1])]);
  expect(await cliMain([command, 'M', '--project', root], { log: () => {}, dependencies: deps(model) })).toBe(0);
  expect(model.doGenerateCalls).toHaveLength(1);
  const usage = await readUsage({ project: root, home: path.join(root, 'user') });
  expect(usage.total.calls).toBe(model.doGenerateCalls.length);
  expect(usage.byCommand[command]?.calls).toBe(model.doGenerateCalls.length);
  expect(usage.byRole[role]?.calls).toBe(model.doGenerateCalls.length);
});

it.each([['reqs', 'SIGINT'], ['plan', 'SIGTERM']] as const)('%s 在业务提交后等待账本，期间 %s 不撤销结果或重发请求', async (command, event) => {
  const { root, artifacts } = command === 'reqs' ? await project() : await plannableProject();
  const home = path.join(root, 'user');
  const { directory } = await projectUsageLocation(root, home);
  const originalMkdir = (await vi.importActual<typeof fs>('node:fs/promises')).mkdir;
  let markEntered!: () => void;
  let release!: () => void;
  const entered = new Promise<void>(resolve => { markEntered = resolve; });
  const released = new Promise<void>(resolve => { release = resolve; });
  vi.mocked(fs.mkdir).mockImplementation(async (...args: Parameters<typeof fs.mkdir>) => {
    if (args[0] === directory) {
      markEntered();
      await released;
    }
    return originalMkdir(...args);
  });
  const priorListeners = process.listeners(event);
  const model = scriptedModel([finish(command === 'reqs' ? reqsOutput('M', [c1]) : [case1])]);
  const result = cliMain([command, 'M', '--project', root], { log: () => {}, dependencies: deps(model) });
  const installed = process.listeners(event).filter(listener => !priorListeners.includes(listener));
  let activeDuringDrain = false;
  let saved: unknown;
  try {
    await Promise.race([entered, result.then(() => { throw new Error('命令在写账本之前已返回'); })]);
    saved = command === 'reqs' ? await artifacts.loadClauses('M') : await artifacts.loadCases('M');
    const [listener] = installed;
    activeDuringDrain = !!listener && process.listeners(event).includes(listener);
    // 只调用本命令注册的信号处理器，不向测试进程发送原生信号。
    if (activeDuringDrain) listener?.call(process, event);
  } finally {
    release();
    await result;
  }
  expect(activeDuringDrain).toBe(true);
  expect(process.listeners(event)).toEqual(priorListeners);
  expect(await result).toBe(0);
  expect(saved).toEqual(command === 'reqs' ? [c1] : [case1]);
  expect(model.doGenerateCalls).toHaveLength(1);
  expect((await readUsage({ project: root, home })).total.calls).toBe(1);
});

it('reqs 提炼失败退出 2，原条款文件字节保持不变', async () => {
  const { root, artifacts } = await project();
  await artifacts.saveClauses('M', [c1]);
  const before = await artifacts.readBytes('requirements/M.yaml');
  const bad: ScriptStep = { text: '无工具' };
  expect(await cliMain(['reqs', 'M', '--project', root], { log: () => {}, dependencies: deps(scriptedModel([bad, bad, bad])) })).toBe(2);
  expect(await artifacts.readBytes('requirements/M.yaml')).toEqual(before);
});

it('reqs 空文档列表是门禁，缺失文档和父目录逃逸是宿主错误', async () => {
  for (const [docs, code, diagnostic] of [[[], 2, 'requirementsDocs 为空'], [['missing.md'], 3, '需求文档'], [['../外部.md'], 3, '路径']] as const) {
    const { root, artifacts } = await project([...docs]);
    const model = scriptedModel([]);
    const out: string[] = [];
    expect(await cliMain(['reqs', 'M', '--project', root], { log: (s) => out.push(s), dependencies: deps(model) })).toBe(code);
    expect(out.join('\n')).toContain(diagnostic);
    expect(model.doGenerateCalls).toHaveLength(0);
    expect(await artifacts.list('requirements')).toEqual([]);
  }
});

it('reqs 拒绝真实目录链接逃逸，外部需求不进入模型', async () => {
  const { root, artifacts } = await project(['link/需求.md']);
  const outside = await tempRoot();
  await writeFile(path.join(outside, '需求.md'), '外部秘密');
  await symlink(outside, path.join(root, 'link'), process.platform === 'win32' ? 'junction' : 'dir');
  const model = scriptedModel([]);
  const out: string[] = [];
  expect(await cliMain(['reqs', 'M', '--project', root], { log: (s) => out.push(s), dependencies: deps(model) })).toBe(3);
  expect(out.join('\n')).toMatch(/符号链接|联接/);
  expect(model.doGenerateCalls).toHaveLength(0);
  expect(await artifacts.list('requirements')).toEqual([]);
});

it.each(['.env', 'docs/credentials.json'])('reqs 不把凭证文件 %s 发送给模型', async (file) => {
  const { root } = await project([file]);
  await writeFile(path.join(root, file), '私密凭证');
  const model = scriptedModel([]);
  const out: string[] = [];
  expect(await cliMain(['reqs', 'M', '--project', root], { log: (s) => out.push(s), dependencies: deps(model) })).toBe(3);
  expect(out.join('\n')).toContain('不允许读取');
  expect(model.doGenerateCalls).toHaveLength(0);
});

it.each(['单文件', '总量'])('reqs 保留既有文档大小限额（%s），超限不调用模型', async (kind) => {
  const files = kind === '单文件' ? ['large.md'] : ['a.md', 'b.md', 'c.md'];
  const { root } = await project(files);
  for (const file of files) await writeFile(path.join(root, file), Buffer.alloc(1024 * 1024 + (kind === '单文件' ? 1 : 0), 'a'));
  const model = scriptedModel([]);
  const out: string[] = [];
  expect(await cliMain(['reqs', 'M', '--project', root], { log: (s) => out.push(s), dependencies: deps(model) })).toBe(3);
  expect(out.join('\n')).toMatch(/大小|限制/);
  expect(model.doGenerateCalls).toHaveLength(0);
});

it('reqs 将点路径和反斜杠规范为可校验的文档来源', async () => {
  const { root, artifacts } = await project(['./docs\\需求.md']);
  const model = scriptedModel([finish(reqsOutput('M', [c1]))]);
  expect(await cliMain(['reqs', 'M', '--project', root], { log: () => {}, dependencies: deps(model) })).toBe(0);
  expect(await artifacts.loadClauses('M')).toEqual([c1]);
  expect(userMessage(model).documents).toEqual([{ file: 'docs/需求.md', text: doc }]);
});

it.each(['缺失', '未确认', '失效', '无效'])('plan 画像%s时退出 2，不调用模型也不写用例', async (kind) => {
  const { root, artifacts } = await project();
  const approvals = Approvals.empty();
  if (kind !== '缺失') await approveProfile(artifacts, approvals);
  if (kind === '未确认') approvals.revoke('profile', 'auth.yaml');
  if (kind === '失效') await artifacts.writeYaml('system/auth.yaml', { version: 1, actors: { other: { kind: 'anonymous' } } });
  if (kind === '无效') await artifacts.writeYaml('system/auth.yaml', { invalid: true });
  await approvals.save(artifacts);
  await artifacts.saveClauses('M', [c1]);
  const model = scriptedModel([]);
  const out: string[] = [];
  expect(await cliMain(['plan', 'M', '--project', root], { log: (s) => out.push(s), dependencies: deps(model) })).toBe(2);
  expect(out.join('\n')).toContain('画像');
  expect(model.doGenerateCalls).toHaveLength(0);
  expect(await artifacts.list('cases')).toEqual([]);
});

it('plan 无已确认 active 条款时门禁退出，不解析模型', async () => {
  const { root, artifacts, approvals } = await plannableProject();
  const inactive = { ...c1, status: 'unclear' as const };
  await artifacts.saveClauses('M', [inactive, c2]);
  approvals.approve('clause', inactive.id, inactive, '人工');
  await approvals.save(artifacts);
  const factory = vi.fn(() => scriptedModel([]));
  expect(await cliMain(['plan', 'M', '--project', root], { log: () => {}, dependencies: { modelOptions: { env: {}, factories: { openai: factory } } } })).toBe(2);
  expect(factory).not.toHaveBeenCalled();
  expect(await artifacts.list('cases')).toEqual([]);
});

it('plan 只用已确认 active 条款，保留绑定确认的用例、替换其余草稿并报告覆盖率', async () => {
  const { root, artifacts, approvals } = await plannableProject();
  const inactive = { ...c1, id: 'M-AC-3', status: 'unclear' as const, text: '非 active 不应参与生成' };
  const stale = { ...c1, id: 'M-AC-4', text: '已修改的过期条款' };
  await artifacts.saveClauses('M', [c1, c2, inactive, stale]);
  approvals.approve('clause', inactive.id, inactive, '人工');
  approvals.approve('clause', stale.id, { ...stale, text: '修改前' }, '人工');
  const confirmed = TestCaseSchema.parse({ ...case1, id: 'M-TC-5', steps: ['人工确认的下单步骤'] });
  await artifacts.saveCases('M', [confirmed, { ...case1, id: 'M-TC-9' }]);
  approvals.approveCase(confirmed, [c1, c2], '人工');
  await approvals.save(artifacts);
  const before = await artifacts.readBytes('approvals.json');
  const model = scriptedModel([finish([case1])]);
  const out: string[] = [];
  expect(await cliMain(['plan', 'M', '--project', root], { log: (s) => out.push(s), dependencies: deps(model) })).toBe(0);
  expect(await artifacts.loadCases('M')).toEqual([case1, confirmed]);
  expect(userMessage(model).clauses).toEqual([{ id: c1.id, text: c1.text, source: c1.source }]);
  expect(userMessage(model).knownCases).toEqual([confirmed]);
  expect(await artifacts.readBytes('approvals.json')).toEqual(before);
  expect(out.join('\n')).toContain('条款覆盖 1/1');
});

it('plan 使用跨模块全部覆盖条款判断用例确认，覆盖内容改动后不再保留旧用例', async () => {
  const { root, artifacts, approvals } = await plannableProject();
  const external = { ...c2, id: 'N-AC-1' };
  await artifacts.saveClauses('N', [external]);
  const bound = { ...case1, id: 'M-TC-5', covers: [c1.id, external.id] };
  await artifacts.saveCases('M', [bound]);
  approvals.approveCase(bound, [c1, external], '人工');
  await approvals.save(artifacts);
  const model = scriptedModel([finish([])]);
  expect(await cliMain(['plan', 'M', '--project', root], { log: () => {}, dependencies: deps(model) })).toBe(0);
  expect(await artifacts.loadCases('M')).toEqual([bound]);
  expect(userMessage(model).knownCases).toEqual([bound]);
  await artifacts.saveClauses('N', [{ ...external, text: '已改动的覆盖条款' }]);
  const next = scriptedModel([finish([case1])]);
  expect(await cliMain(['plan', 'M', '--project', root], { log: () => {}, dependencies: deps(next) })).toBe(0);
  expect(await artifacts.loadCases('M')).toEqual([case1]);
  expect(userMessage(next).knownCases).toEqual([]);
});

it('plan 模型输出失败不修改用例文件；成功时报告未覆盖条款', async () => {
  const { root, artifacts, approvals } = await plannableProject();
  approvals.approve('clause', c2.id, c2, '人工');
  await approvals.save(artifacts);
  await artifacts.saveCases('M', [case1]);
  const before = await artifacts.readBytes('cases/M.yaml');
  const invalid = finish([{ ...case1, covers: ['N-AC-1'] }]);
  expect(await cliMain(['plan', 'M', '--project', root], { log: () => {}, dependencies: deps(scriptedModel([invalid, invalid, invalid])) })).toBe(2);
  expect(await artifacts.readBytes('cases/M.yaml')).toEqual(before);
  const out: string[] = [];
  expect(await cliMain(['plan', 'M', '--project', root], { log: (s) => out.push(s), dependencies: deps(scriptedModel([finish([case1])])) })).toBe(0);
  expect(out.join('\n')).toContain('条款覆盖 1/2');
  expect(out.join('\n')).toContain('未覆盖条款：M-AC-2');
});

it.each(['reqs', 'plan'] as const)('%s 预先取消不读写工件、不解析模型', async (command) => {
  const { root, artifacts } = await plannableProject();
  await artifacts.saveCases('M', [case1]);
  const clauses = await artifacts.readBytes('requirements/M.yaml');
  const cases = await artifacts.readBytes('cases/M.yaml');
  const approvals = await artifacts.readBytes('approvals.json');
  const factory = vi.fn(() => scriptedModel([]));
  const load = vi.spyOn(ArtifactStore.prototype, 'loadConfig');
  expect(await cliMain([command, 'M', '--project', root], { log: () => {}, signal: AbortSignal.abort(), dependencies: { modelOptions: { env: {}, factories: { openai: factory } } } })).toBe(2);
  expect(load).not.toHaveBeenCalled();
  expect(factory).not.toHaveBeenCalled();
  expect(await artifacts.readBytes('requirements/M.yaml')).toEqual(clauses);
  expect(await artifacts.readBytes('cases/M.yaml')).toEqual(cases);
  expect(await artifacts.readBytes('approvals.json')).toEqual(approvals);
});

it.each(['reqs', 'plan'] as const)('%s 读取后取消不解析模型也不写草稿', async (command) => {
  const { root, artifacts } = await plannableProject();
  const before = await artifacts.readBytes('requirements/M.yaml');
  const controller = new AbortController();
  const original = ArtifactStore.prototype.loadClauses;
  vi.spyOn(ArtifactStore.prototype, 'loadClauses').mockImplementation(async function (this: ArtifactStore, module) {
    const clauses = await original.call(this, module);
    controller.abort();
    return clauses;
  });
  const factory = vi.fn(() => scriptedModel([]));
  expect(await cliMain([command, 'M', '--project', root], { log: () => {}, signal: controller.signal, dependencies: { modelOptions: { env: {}, factories: { openai: factory } } } })).toBe(2);
  expect(factory).not.toHaveBeenCalled();
  expect(await artifacts.readBytes('requirements/M.yaml')).toEqual(before);
  expect(await artifacts.list('cases')).toEqual([]);
});

it.each(['reqs', 'plan'] as const)('%s 模型返回时取消不写草稿', async (command) => {
  const { root, artifacts } = await plannableProject();
  const before = await artifacts.readBytes('requirements/M.yaml');
  const controller = new AbortController();
  const model = scriptedModel([finish(command === 'reqs' ? reqsOutput('M', [c2]) : [case1])]);
  const generate = model.doGenerate.bind(model);
  vi.spyOn(model, 'doGenerate').mockImplementation(async (options) => {
    const result = await generate(options);
    controller.abort();
    return result;
  });
  expect(await cliMain([command, 'M', '--project', root], { log: () => {}, signal: controller.signal, dependencies: deps(model) })).toBe(2);
  expect(await artifacts.readBytes('requirements/M.yaml')).toEqual(before);
  expect(await artifacts.list('cases')).toEqual([]);
});

it.each(['reqs', 'plan'] as const)('%s 真实写入错误与取消同时发生仍退出 3', async (command) => {
  const { root, artifacts } = await plannableProject();
  const rel = command === 'reqs' ? 'requirements/M.yaml' : 'cases/M.yaml';
  const controller = new AbortController();
  const original = ArtifactStore.prototype.writeYaml;
  vi.spyOn(ArtifactStore.prototype, 'writeYaml').mockImplementation(async function (this: ArtifactStore, file, value) {
    if (file === rel) {
      await rm(this.resolve(rel), { force: true });
      await mkdir(this.resolve(rel), { recursive: true });
    }
    try { await original.call(this, file, value); }
    catch (error) { controller.abort(); throw error; }
  });
  const model = scriptedModel([finish(command === 'reqs' ? reqsOutput('M', [c2]) : [case1])]);
  const out: string[] = [];
  expect(await cliMain([command, 'M', '--project', root], { log: (s) => out.push(s), signal: controller.signal, dependencies: deps(model) })).toBe(3);
  expect(out.join('\n')).toContain('工件写入失败');
});

it('reqs 文档读取真实失败与取消同时发生仍退出 3', async () => {
  const { root, artifacts } = await project();
  const controller = new AbortController();
  const original = (await vi.importActual<typeof fs>('node:fs/promises')).lstat;
  vi.spyOn(fs, 'lstat').mockImplementation(async (...args: Parameters<typeof fs.lstat>) => {
    if (String(args[0]).endsWith(path.join('docs', '需求.md'))) {
      controller.abort();
      throw Object.assign(new Error('真实读取故障'), { code: 'EACCES' });
    }
    return original(...args);
  });
  const model = scriptedModel([]);
  const out: string[] = [];
  const code = await cliMain(['reqs', 'M', '--project', root], { log: (s) => out.push(s), signal: controller.signal, dependencies: deps(model) });
  expect(code).toBe(3);
  expect(out.join('\n')).toContain('读取项目文件失败');
  expect(model.doGenerateCalls).toHaveLength(0);
  expect(await artifacts.list('requirements')).toEqual([]);
});

it('plan 真实画像读取错误不被当成画像门禁', async () => {
  const { root, artifacts } = await plannableProject();
  await rm(artifacts.resolve('system/auth.yaml'));
  await mkdir(artifacts.resolve('system/auth.yaml'));
  const model = scriptedModel([]);
  const out: string[] = [];
  expect(await cliMain(['plan', 'M', '--project', root], { log: (s) => out.push(s), dependencies: deps(model) })).toBe(3);
  expect(out.join('\n')).toContain('工件读取失败');
  expect(model.doGenerateCalls).toHaveLength(0);
});

const docTwo = '二号文档独有内容\n';
async function addNestedDoc(root: string) {
  await mkdir(path.join(root, 'docs', '子'), { recursive: true });
  await writeFile(path.join(root, 'docs', '子', '二.md'), docTwo);
}
const notesWithDocs = '# 笔记\n\n## 需求文档\n\n- `docs/` 需求目录\n';

it('reqs 支持目录写法，递归展开的文档都进入模型', async () => {
  const { root } = await project(['docs/']);
  await addNestedDoc(root);
  const model = scriptedModel([finish(reqsOutput('M', [c1, c2]))]);
  expect(await cliMain(['reqs', 'M', '--project', root], { log: () => {}, dependencies: deps(model) })).toBe(0);
  const prompt = JSON.stringify(model.doGenerateCalls[0]!.prompt);
  expect(prompt).toContain('docs/需求.md');
  expect(prompt).toContain('docs/子/二.md');
  expect(prompt).toContain('二号文档独有内容');
});

it('reqs 目录不存在或没有 .md 时退出 2 且不调用模型', async () => {
  const { root } = await project(['nothing/']);
  const model = scriptedModel([]);
  const out: string[] = [];
  expect(await cliMain(['reqs', 'M', '--project', root], { log: (s) => out.push(s), dependencies: deps(model) })).toBe(2);
  expect(out.join('\n')).toContain('没有 .md');
  expect(model.doGenerateCalls).toHaveLength(0);
});

it('config 的 requirementsDocs 为空时使用已确认笔记的需求文档小节', async () => {
  const { root, artifacts } = await project([]);
  await addNestedDoc(root);
  await artifacts.writeBytes('notes.md', Buffer.from(notesWithDocs));
  const approvals = await Approvals.load(artifacts);
  approvals.approve('notes', 'project', notesWithDocs, '人工');
  await approvals.save(artifacts);
  const model = scriptedModel([finish(reqsOutput('M', [c1, c2]))]);
  expect(await cliMain(['reqs', 'M', '--project', root], { log: () => {}, dependencies: deps(model) })).toBe(0);
  expect(JSON.stringify(model.doGenerateCalls[0]!.prompt)).toContain('docs/子/二.md');
});

it.each(['docs/需求.md', 'docs/'])('reqs 拒绝没有宿主登记证据的自动笔记：%s', async (entry) => {
  const { root, artifacts } = await project([]);
  const notes = `# 笔记\n\n## 需求文档\n\n- \`${entry}\`\n`;
  await artifacts.writeBytes('notes.md', Buffer.from(notes));
  const approvals = Approvals.empty();
  approvals.approve('notes', 'project', notes, 'auto');
  await approvals.save(artifacts);
  const model = scriptedModel([finish(reqsOutput('M', [c1]))]);
  const out: string[] = [];
  expect(await cliMain(['reqs', 'M', '--project', root], { log: (s) => out.push(s), dependencies: deps(model) })).toBe(2);
  expect(out.join('\n')).toMatch(/requirementsDocs.*review notes/);
  expect(model.doGenerateCalls).toHaveLength(0);
  expect(await artifacts.list('requirements')).toEqual([]);
});

it('自动笔记的宿主登记记录损坏时阻断并提示人工处理', async () => {
  const { root, artifacts } = await project([]);
  await artifacts.writeBytes('notes.md', Buffer.from(notesWithDocs));
  const approvals = Approvals.empty();
  approvals.approve('notes', 'project', notesWithDocs, 'auto');
  await approvals.save(artifacts);
  await artifacts.writeBytes('notes-discovery.json', Buffer.from('{无效记录'));
  const model = scriptedModel([]);
  const out: string[] = [];
  expect(await cliMain(['reqs', 'M', '--project', root], { log: (s) => out.push(s), dependencies: deps(model) })).toBe(2);
  expect(out.join('\n')).toMatch(/登记记录.*requirementsDocs.*review notes/);
  expect(model.doGenerateCalls).toHaveLength(0);
});

it('笔记未确认时拒绝使用其需求文档小节，提示先审核笔记', async () => {
  const { root, artifacts } = await project([]);
  await artifacts.writeBytes('notes.md', Buffer.from(notesWithDocs));
  const model = scriptedModel([]);
  const out: string[] = [];
  expect(await cliMain(['reqs', 'M', '--project', root], { log: (s) => out.push(s), dependencies: deps(model) })).toBe(2);
  expect(out.join('\n')).toContain('review notes');
  expect(model.doGenerateCalls).toHaveLength(0);
});

it('config 的 requirementsDocs 非空时优先，忽略未确认的笔记小节', async () => {
  const { root, artifacts } = await project(['docs/需求.md']);
  await addNestedDoc(root);
  await artifacts.writeBytes('notes.md', Buffer.from(notesWithDocs));
  const model = scriptedModel([finish(reqsOutput('M', [c1, c2]))]);
  expect(await cliMain(['reqs', 'M', '--project', root], { log: () => {}, dependencies: deps(model) })).toBe(0);
  expect(JSON.stringify(model.doGenerateCalls[0]!.prompt)).not.toContain('二号文档独有内容');
});

it('两处都没有登记时提示 requirementsDocs 为空并说明笔记小节', async () => {
  const { root, artifacts } = await project([]);
  await artifacts.writeBytes('notes.md', Buffer.from('# 笔记\n\n## 需求文档\n\n未发现\n'));
  const out: string[] = [];
  expect(await cliMain(['reqs', 'M', '--project', root], { log: (s) => out.push(s), dependencies: deps(scriptedModel([])) })).toBe(2);
  expect(out.join('\n')).toContain('requirementsDocs 为空');
  expect(out.join('\n')).toContain('需求文档');
});

it('reqs 显式绝对路径不会被改写成项目内文件，直接按宿主错误拒绝', async () => {
  const { root, artifacts } = await project(['/docs/需求.md']);
  const model = scriptedModel([]);
  const out: string[] = [];
  expect(await cliMain(['reqs', 'M', '--project', root], { log: (s) => out.push(s), dependencies: deps(model) })).toBe(3);
  expect(out.join('\n')).toContain('路径');
  expect(model.doGenerateCalls).toHaveLength(0);
  expect(await artifacts.list('requirements')).toEqual([]);
});

it('需求文档目录宿主读取故障按宿主错误退出三，不调用模型', async () => {
  const { root } = await project(['docs/']);
  const original = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
  vi.mocked(fs.opendir).mockImplementation(((path: Parameters<typeof fs.opendir>[0], options?: Parameters<typeof fs.opendir>[1]) =>
    String(path).replaceAll('\\', '/').endsWith('/docs')
      ? Promise.reject(Object.assign(new Error('宿主故障'), { code: 'EACCES' }))
      : (original.opendir as typeof fs.opendir)(path, options)) as typeof fs.opendir);
  const model = scriptedModel([finish(reqsOutput('M', [c1, c2]))]);
  const code = await cliMain(['reqs', 'M', '--project', root], { log: () => {}, dependencies: deps(model) });
  expect(code).toBe(3);
  expect(model.doGenerateCalls).toHaveLength(0);
});

it.each([
  ['reqs', '条款提炼（主题 M）', [finish(reqsOutput('M', [c1, c2]))]],
  ['plan', '用例规划（模块 M）', [finish([case1])]],
] as const)('%s 模型失败后经宿主询问重试成功', async (command, title, okSteps) => {
  const { root } = command === 'reqs' ? await project() : await plannableProject();
  const model = scriptedModel([{ error: new Error('上游过载') }, ...okSteps]);
  const asks: Array<{ title: string; reason: string; detail: string }> = [];
  const code = await cliMain([command, 'M', '--project', root], { log: () => {}, dependencies: { ...deps(model), failurePrompt: async (info) => { asks.push(info); return 'retry'; } } });
  expect(code).toBe(0);
  // plan 显式传 allowSkip（单模块为 false），reqs 不传该字段。
  expect(asks).toEqual([{ title, reason: 'model-error', detail: '上游过载', ...(command === 'plan' ? { allowSkip: false } : {}) }]);
  expect(model.doGenerateCalls).toHaveLength(2);
});

it('reqs 宿主回答跳过时不重试并按失败退出', async () => {
  const { root } = await project();
  const model = scriptedModel([{ error: new Error('上游过载') }]);
  const logs: string[] = [];
  const code = await cliMain(['reqs', 'M', '--project', root], { log: (s) => logs.push(s), dependencies: { ...deps(model), failurePrompt: async () => 'skip' } });
  expect(code).toBe(2);
  expect(model.doGenerateCalls).toHaveLength(1);
  expect(logs.join('\n')).toContain('提炼未完成');
});

it('失败询问收到的详情已按已知密钥脱敏', async () => {
  const { root } = await project();
  const model = scriptedModel([{ error: new Error('鉴权失败：fixture-key') }]);
  const details: string[] = [];
  const code = await cliMain(['reqs', 'M', '--project', root], { log: () => {}, dependencies: { ...deps(model), failurePrompt: async (info) => { details.push(info.detail); return 'abort'; } } });
  expect(code).toBe(2);
  expect(details).toEqual(['鉴权失败：[REDACTED]']);
});

it('plan 全部模块依次生成，无条款模块跳过', async () => {
  const { root, artifacts } = await project();
  const approvals = Approvals.empty();
  await approveProfile(artifacts, approvals);
  const a = ClauseSchema.parse({ id: 'A-AC-1', text: 'A 条款', source: { file: 'docs/需求.md', line: 1, excerpt: '用户可以下单' } });
  const b = ClauseSchema.parse({ id: 'B-AC-1', text: 'B 条款', source: { file: 'docs/需求.md', line: 2, excerpt: '订单列表按时间倒序' } });
  await artifacts.saveClauses('A', [a]);
  await artifacts.saveClauses('B', [b]);
  approvals.approve('clause', a.id, a, '人工');
  await approvals.save(artifacts);
  const model = scriptedModel([
    finish([{ id: 'A-TC-1', covers: ['A-AC-1'], fixtures: [], actor: 'guest', steps: ['A'], expectations: [{ id: 'E1', text: 'A', evidence: ['dom'] }] }]),
  ]);
  const logs: string[] = [];
  expect(await cliMain(['plan', '--project', root], { log: (line) => logs.push(line), dependencies: deps(model) })).toBe(0);
  expect(await artifacts.loadCases('A')).toHaveLength(1);
  expect(logs.join('\n')).toContain('模块 B 没有已确认且 active 的条款，跳过');
  expect(logs.join('\n')).toContain('模块 A'); // 成功写入提示
});

it.each(['skip', 'abort'] as const)('plan 全部模块失败时按 %s 处置', async (decision) => {
  const { root, artifacts } = await project();
  const approvals = Approvals.empty();
  await approveProfile(artifacts, approvals);
  const a = ClauseSchema.parse({ id: 'A-AC-1', text: 'A 条款', source: { file: 'docs/需求.md', line: 1, excerpt: '用户可以下单' } });
  const b = ClauseSchema.parse({ id: 'B-AC-1', text: 'B 条款', source: { file: 'docs/需求.md', line: 2, excerpt: '订单列表按时间倒序' } });
  await artifacts.saveClauses('A', [a]);
  await artifacts.saveClauses('B', [b]);
  approvals.approve('clause', a.id, a, '人工');
  approvals.approve('clause', b.id, b, '人工');
  await approvals.save(artifacts);
  const model = scriptedModel([
    { error: new Error('上游过载') },
    finish([{ id: 'B-TC-1', covers: ['B-AC-1'], fixtures: [], actor: 'guest', steps: ['B'], expectations: [{ id: 'E1', text: 'B', evidence: ['dom'] }] }]),
  ]);
  const asks: Array<{ allowSkip?: boolean }> = [];
  const code = await cliMain(['plan', '--project', root], {
    log: () => {},
    dependencies: { ...deps(model), failurePrompt: async (info) => { asks.push(info); return decision; } },
  });
  expect(code).toBe(2);
  expect(asks[0]).toMatchObject({ title: '用例规划（模块 A）', allowSkip: true });
  expect(await artifacts.loadCases('A')).toEqual([]);
  if (decision === 'skip') expect(await artifacts.loadCases('B')).toHaveLength(1);
  else expect(model.doGenerateCalls).toHaveLength(1);
});

it('plan 指定不存在模块时列出可选模块并退出 2', async () => {
  const { root } = await plannableProject();
  const logs: string[] = [];
  expect(await cliMain(['plan', '不存在', '--project', root], { log: (line) => logs.push(line), dependencies: deps(scriptedModel([])) })).toBe(2);
  expect(logs.join('\n')).toContain('模块不存在：不存在');
  expect(logs.join('\n')).toContain('可选模块：M');
});
