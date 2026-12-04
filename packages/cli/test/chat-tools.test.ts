import { afterEach, expect, it } from 'vitest';
import { RunResultSchema } from '@crosscheck/core';
import type { ProjectStatus } from '@crosscheck/tui';
import { clause, cleanupProjects, createProject, testCase } from '../../tui/test/fixture';
import {
  CHAT_TOOL_LIMITS, createChatTools, deriveNextSteps, loadCasesOverview, loadProjectStatus, loadRequirementsOverview, truncateText,
} from '../src/chat-tools';
import { writeRunFixture } from './chat-fixture';
import { loadRunReport, loadRunsOverview } from '../src/chat-tools';
import { loadCaseHistory, loadRunsComparison } from '../src/chat-tools';

afterEach(async () => { await cleanupProjects(); });

const emptyCount = { total: 0, pending: 0, issues: [] };
function statusOf(overrides: Partial<ProjectStatus>): ProjectStatus {
  return {
    stage: 'profile',
    profile: { total: 7, pending: 0, issues: [] },
    approvedProfiles: [],
    clauses: emptyCount,
    cases: emptyCount,
    latestRun: { state: 'missing' },
    ...overrides,
  };
}

it('project_status 汇总待审核数并把画像待审作为下一步', async () => {
  const { artifacts, session } = await createProject();
  await artifacts.saveClauses('M', [clause(1), clause(2)]);
  const status = await loadProjectStatus({ artifacts, approvals: session.approvals });
  expect(status.profile).toMatchObject({ total: 7, pending: 7 });
  expect(status.clauses).toMatchObject({ total: 2, pending: 2 });
  expect(status.nextSteps).toEqual(['/review profile']);
});

it('下一步命令按工作流依次推导', () => {
  expect(deriveNextSteps(statusOf({}))).toEqual(['/reqs']);
  expect(deriveNextSteps(statusOf({ profile: { total: 7, pending: 7, issues: [] } }))).toEqual(['/review profile']);
  expect(deriveNextSteps(statusOf({ profile: { total: 7, pending: 0, issues: [] } }))).toEqual(['/reqs']);
  expect(deriveNextSteps(statusOf({ profile: { total: 7, pending: 0, issues: [] }, clauses: { total: 2, pending: 2, issues: [] } }))).toEqual(['/review clauses']);
  expect(deriveNextSteps(statusOf({ profile: { total: 7, pending: 0, issues: [] }, clauses: { total: 2, pending: 0, issues: [] } }))).toEqual(['/plan']);
  expect(deriveNextSteps(statusOf({ profile: { total: 7, pending: 0, issues: [] }, clauses: { total: 2, pending: 0, issues: [] }, cases: { total: 3, pending: 0, issues: [] }, latestRun: { state: 'ready', runId: 'r', start: '2026-12-01T00:00:00.000Z', status: 'completed', resultStatus: 'FAIL', counts: { PASS: 0, FAIL: 1, DISPUTED: 0, UNCLEAR: 0, UNRESOLVED: 0, ERROR: 0, BLOCKED: 0 }, pendingDispositions: 1 } }))).toEqual(['/review results']);
  expect(deriveNextSteps(statusOf({ profile: { total: 7, pending: 0, issues: [] }, clauses: { total: 2, pending: 0, issues: [] }, cases: { total: 3, pending: 0, issues: [] }, latestRun: { state: 'ready', runId: 'r', start: '2026-12-01T00:00:00.000Z', status: 'completed', resultStatus: 'PASS', counts: { PASS: 1, FAIL: 0, DISPUTED: 0, UNCLEAR: 0, UNRESOLVED: 0, ERROR: 0, BLOCKED: 0 }, pendingDispositions: 0 } }))).toEqual(['/report', '/run']);
});

it('条款与用例清单包含确认状态，过长文本截断', async () => {
  const { artifacts, session } = await createProject({ profile: false });
  await artifacts.saveClauses('M', [clause(1, { text: '长'.repeat(500) })]);
  await artifacts.saveCases('M', [testCase(1, ['M-AC-1'])]);
  const context = { artifacts, approvals: session.approvals };
  const requirements = await loadRequirementsOverview(context);
  expect(requirements.available).toBe(true);
  if (!requirements.available) throw new Error('不应不可用');
  expect(requirements.total).toBe(1);
  expect(requirements.clauses[0]!.text.endsWith('（已截断）')).toBe(true);
  const cases = await loadCasesOverview(context);
  expect(cases.available).toBe(true);
  if (!cases.available) throw new Error('不应不可用');
  expect(cases.cases[0]).toMatchObject({ id: 'M-TC-1', module: 'M', covers: ['M-AC-1'], expectations: 1 });
});

it('非法模块名返回不可用原因而不是抛出', async () => {
  const { artifacts, session } = await createProject({ profile: false });
  const result = await loadRequirementsOverview({ artifacts, approvals: session.approvals }, '../etc');
  expect(result).toEqual({ available: false, reason: expect.stringContaining('模块名不合法') });
});

const RUN_A = '20261201T010000000Z-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const RUN_B = '20261201T020000000Z-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
const RUN_C = '20261201T030000000Z-cccccccccccccccccccccccccccccccc';

it('list_runs 按新到旧列出运行，不读取汇总', async () => {
  const { artifacts, session } = await createProject({ profile: false });
  await writeRunFixture(artifacts, { runId: RUN_A, start: '2026-12-01T01:00:00.000Z', cases: [{ caseId: 'M-TC-1', expectations: [{ expectationId: 'E1', status: 'FAIL' }] }] });
  await writeRunFixture(artifacts, { runId: RUN_B, start: '2026-12-01T02:00:00.000Z', cases: [{ caseId: 'M-TC-1', expectations: [{ expectationId: 'E1', status: 'PASS' }] }] });
  const runs = await loadRunsOverview({ artifacts, approvals: session.approvals });
  expect(runs.map((item) => item.runId)).toEqual([RUN_B, RUN_A]);
  expect(runs[0]).toMatchObject({ status: 'completed', selectedCases: 1 });
});

it('run_report 默认最新运行，返回问题预期的文本、双方理由与待裁决数', async () => {
  const { artifacts, session } = await createProject({ profile: false });
  await writeRunFixture(artifacts, {
    runId: RUN_A, start: '2026-12-01T01:00:00.000Z',
    cases: [{ caseId: 'M-TC-1', expectations: [{ expectationId: 'E1', status: 'FAIL', reasoning: '接口返回 500' }], suggestions: ['检查下游服务'], drift: [], errors: ['首次超时'] }],
  });
  const report = await loadRunReport({ artifacts, approvals: session.approvals });
  expect(report.available).toBe(true);
  if (!report.available) throw new Error('不应不可用');
  expect(report.runId).toBe(RUN_A);
  expect(report.counts.FAIL).toBe(1);
  expect(report.pendingDispositions).toBe(1);
  expect(report.problems[0]).toMatchObject({
    caseId: 'M-TC-1', expectationId: 'E1', status: 'FAIL', expectationText: '预期 E1 的文本',
    executorReasoning: '接口返回 500', reviewerReasoning: '接口返回 500', suggestions: ['检查下游服务'], reliabilityErrors: ['首次超时'],
  });
});

it('最新运行未完成时返回不可用并给出最近已完成运行', async () => {
  const { artifacts, session } = await createProject({ profile: false });
  await writeRunFixture(artifacts, { runId: RUN_A, start: '2026-12-01T01:00:00.000Z', cases: [{ caseId: 'M-TC-1', expectations: [{ expectationId: 'E1', status: 'PASS' }] }] });
  await writeRunFixture(artifacts, { runId: RUN_B, start: '2026-12-01T02:00:00.000Z', status: 'running', cases: [{ caseId: 'M-TC-1', expectations: [{ expectationId: 'E1', status: 'BLOCKED' }] }] });
  const report = await loadRunReport({ artifacts, approvals: session.approvals });
  expect(report).toMatchObject({ available: false, runId: RUN_B, status: 'running', latestCompletedRunId: RUN_A });
});

it('指定不存在的运行 ID 返回不可用原因', async () => {
  const { artifacts, session } = await createProject({ profile: false });
  const report = await loadRunReport({ artifacts, approvals: session.approvals }, 'not-a-run');
  expect(report.available).toBe(false);
  if (report.available) throw new Error('不应可用');
  expect(report.reason).toContain('运行不可用');
});

it('compare_runs 默认最近两次已完成运行，识别新增失败与修复', async () => {
  const { artifacts, session } = await createProject({ profile: false });
  await writeRunFixture(artifacts, { runId: RUN_A, start: '2026-12-01T01:00:00.000Z', cases: [
    { caseId: 'M-TC-1', expectations: [{ expectationId: 'E1', status: 'PASS' }] },
    { caseId: 'M-TC-2', expectations: [{ expectationId: 'E1', status: 'FAIL' }] },
  ] });
  await writeRunFixture(artifacts, { runId: RUN_B, start: '2026-12-01T02:00:00.000Z', cases: [
    { caseId: 'M-TC-1', expectations: [{ expectationId: 'E1', status: 'FAIL' }] },
    { caseId: 'M-TC-2', expectations: [{ expectationId: 'E1', status: 'PASS' }] },
  ] });
  const result = await loadRunsComparison({ artifacts, approvals: session.approvals });
  expect(result.available).toBe(true);
  if (!result.available) throw new Error('不应不可用');
  expect(result.base.runId).toBe(RUN_A);
  expect(result.current.runId).toBe(RUN_B);
  expect(result.expectations).toEqual(expect.arrayContaining([
    { caseId: 'M-TC-1', expectationId: 'E1', change: 'regressed', from: 'PASS', to: 'FAIL' },
    { caseId: 'M-TC-2', expectationId: 'E1', change: 'fixed', from: 'FAIL', to: 'PASS' },
  ]));
});

it('compare_runs 在不足两次已完成运行时返回不可用', async () => {
  const { artifacts, session } = await createProject({ profile: false });
  await writeRunFixture(artifacts, { runId: RUN_A, start: '2026-12-01T01:00:00.000Z', cases: [{ caseId: 'M-TC-1', expectations: [{ expectationId: 'E1', status: 'PASS' }] }] });
  const result = await loadRunsComparison({ artifacts, approvals: session.approvals });
  expect(result).toEqual({ available: false, reason: expect.stringContaining('至少需要两次已完成运行') });
});

it('compare_runs 单侧指定运行 ID 时按时间方向补齐对侧', async () => {
  const { artifacts, session } = await createProject({ profile: false });
  await writeRunFixture(artifacts, { runId: RUN_A, start: '2026-12-01T01:00:00.000Z', cases: [{ caseId: 'M-TC-1', expectations: [{ expectationId: 'E1', status: 'PASS' }] }] });
  await writeRunFixture(artifacts, { runId: RUN_B, start: '2026-12-01T02:00:00.000Z', cases: [{ caseId: 'M-TC-1', expectations: [{ expectationId: 'E1', status: 'FAIL' }] }] });
  await writeRunFixture(artifacts, { runId: RUN_C, start: '2026-12-01T03:00:00.000Z', cases: [{ caseId: 'M-TC-1', expectations: [{ expectationId: 'E1', status: 'PASS' }] }] });
  const context = { artifacts, approvals: session.approvals };
  const onlyCurrent = await loadRunsComparison(context, undefined, RUN_B);
  expect(onlyCurrent.available).toBe(true);
  if (!onlyCurrent.available) throw new Error('不应不可用');
  expect(onlyCurrent.base.runId).toBe(RUN_A);
  expect(onlyCurrent.current.runId).toBe(RUN_B);
  const onlyBase = await loadRunsComparison(context, RUN_B);
  expect(onlyBase.available).toBe(true);
  if (!onlyBase.available) throw new Error('不应不可用');
  expect(onlyBase.base.runId).toBe(RUN_B);
  expect(onlyBase.current.runId).toBe(RUN_C);
});

it('compare_runs 单侧指定最旧或最新运行时返回方向性不可用原因', async () => {
  const { artifacts, session } = await createProject({ profile: false });
  await writeRunFixture(artifacts, { runId: RUN_A, start: '2026-12-01T01:00:00.000Z', cases: [{ caseId: 'M-TC-1', expectations: [{ expectationId: 'E1', status: 'PASS' }] }] });
  await writeRunFixture(artifacts, { runId: RUN_B, start: '2026-12-01T02:00:00.000Z', cases: [{ caseId: 'M-TC-1', expectations: [{ expectationId: 'E1', status: 'FAIL' }] }] });
  await writeRunFixture(artifacts, { runId: RUN_C, start: '2026-12-01T03:00:00.000Z', cases: [{ caseId: 'M-TC-1', expectations: [{ expectationId: 'E1', status: 'PASS' }] }] });
  const context = { artifacts, approvals: session.approvals };
  expect(await loadRunsComparison(context, RUN_C)).toEqual({ available: false, reason: expect.stringContaining('之后没有更新的已完成运行') });
  expect(await loadRunsComparison(context, undefined, RUN_A)).toEqual({ available: false, reason: expect.stringContaining('之前没有更早的已完成运行') });
});

it('compare_runs 显式反转两次运行顺序时拒绝对比', async () => {
  const { artifacts, session } = await createProject({ profile: false });
  await writeRunFixture(artifacts, { runId: RUN_A, start: '2026-12-01T01:00:00.000Z', cases: [{ caseId: 'M-TC-1', expectations: [{ expectationId: 'E1', status: 'PASS' }] }] });
  await writeRunFixture(artifacts, { runId: RUN_C, start: '2026-12-01T03:00:00.000Z', cases: [{ caseId: 'M-TC-1', expectations: [{ expectationId: 'E1', status: 'PASS' }] }] });
  const result = await loadRunsComparison({ artifacts, approvals: session.approvals }, RUN_C, RUN_A);
  expect(result).toEqual({ available: false, reason: expect.stringContaining('base 运行必须早于 current 运行') });
});

it('case_history 从新到旧返回该用例的尝试与预期状态', async () => {
  const { artifacts, session } = await createProject({ profile: false });
  await writeRunFixture(artifacts, { runId: RUN_A, start: '2026-12-01T01:00:00.000Z', cases: [{ caseId: 'M-TC-1', expectations: [{ expectationId: 'E1', status: 'FAIL' }] }] });
  await writeRunFixture(artifacts, { runId: RUN_B, start: '2026-12-01T02:00:00.000Z', cases: [
    { caseId: 'M-TC-1', attempt: 1, expectations: [{ expectationId: 'E1', status: 'FAIL' }] },
    { caseId: 'M-TC-1', attempt: 2, expectations: [{ expectationId: 'E1', status: 'PASS' }] },
    { caseId: 'M-TC-2', expectations: [{ expectationId: 'E1', status: 'PASS' }] },
  ] });
  const history = await loadCaseHistory({ artifacts, approvals: session.approvals }, 'M-TC-1');
  expect(history.available).toBe(true);
  if (!history.available) throw new Error('不应不可用');
  expect(history.runs.map((item) => item.runId)).toEqual([RUN_B, RUN_A]);
  expect(history.runs[0]!.attempts.map((item) => [item.attempt, item.status])).toEqual([[1, 'FAIL'], [2, 'PASS']]);
});

it('多次尝试运行仍写出合法且每用例唯一的汇总', async () => {
  const { artifacts } = await createProject({ profile: false });
  await writeRunFixture(artifacts, { runId: RUN_B, start: '2026-12-01T02:00:00.000Z', cases: [
    { caseId: 'M-TC-1', attempt: 1, expectations: [{ expectationId: 'E1', status: 'FAIL' }] },
    { caseId: 'M-TC-1', attempt: 2, expectations: [{ expectationId: 'E1', status: 'PASS' }] },
    { caseId: 'M-TC-2', expectations: [{ expectationId: 'E1', status: 'PASS' }] },
  ] });
  const bytes = await artifacts.readBytes(`runs/${RUN_B}/results.json`);
  if (!bytes) throw new Error('汇总缺失');
  const parsed = RunResultSchema.safeParse(JSON.parse(bytes.toString('utf8')));
  if (!parsed.success) throw new Error('汇总应当合法');
  expect(new Set(parsed.data.cases.map((item) => item.caseId)).size).toBe(parsed.data.cases.length);
  expect(parsed.data.cases.find((item) => item.caseId === 'M-TC-1')?.attempt).toBe(2);
});

it('case_history 对非法用例 ID 返回不可用原因', async () => {
  const { artifacts, session } = await createProject({ profile: false });
  const history = await loadCaseHistory({ artifacts, approvals: session.approvals }, '../secret');
  expect(history).toEqual({ available: false, reason: expect.stringContaining('用例 ID 不合法') });
});

it('创建七个只读工具，全部属于 project 类别', async () => {
  const { artifacts, session } = await createProject({ profile: false });
  const tools = createChatTools({ artifacts, approvals: session.approvals });
  expect(tools.map((tool) => tool.name)).toEqual(['project_status', 'list_runs', 'run_report', 'list_requirements', 'list_cases', 'compare_runs', 'case_history']);
  expect(tools.every((tool) => tool.category === 'project')).toBe(true);
  expect(CHAT_TOOL_LIMITS.listRows).toBe(300);
  expect(truncateText('abcdef', 3)).toBe('abc…（已截断）');
});
