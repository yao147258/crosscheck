import { describe, expect, it } from 'vitest';
import { ClauseSchema, ProfileSchema, TestCaseSchema } from '@crosscheck/core';
import { casesForPlan } from '../src/index';

// 复用 generate-cases.test.ts 的 profile/clause 构造方式，api operation 名用 ASCII（生产 ProfileNameSchema 仅 ASCII）
const clause = ClauseSchema.parse({ id: 'M-AC-1', text: '用户可以下单', source: { file: 'r.md', line: 1, excerpt: '用户可以下单' } });
const baseProfile = ProfileSchema.parse({
  'environments.yaml': { version: 1, environments: { local: { baseURL: 'http://localhost:3000', healthcheck: 'http://localhost:3000/health', reset: 'reset' } } },
  'auth.yaml': { version: 1, actors: { guest: { kind: 'anonymous' } } },
  'api-catalog.yaml': { version: 1, operations: {} },
  'pages.yaml': { version: 1, pages: {} },
  'data-model.yaml': { version: 1, queries: {} },
  'fixtures.yaml': { version: 1, fixtures: { reset: { kind: 'command', command: { program: 'node', argv: ['reset.js'] } } } },
  'guardrails.yaml': { allowedHosts: ['localhost:3000'] },
});
const profileWithOp = ProfileSchema.parse({
  ...baseProfile,
  'api-catalog.yaml': {
    version: 1,
    operations: { 'create-order': { environment: 'local', method: 'POST', path: '/orders', description: '创建订单', sources: [{ file: 'r.md', line: 1, excerpt: '创建订单' }] } },
  },
});

// 合法 scripted 用例：apiRequest + assert 步，断言恰被一个 assert 步引用
const scriptedApiCase = {
  mode: 'scripted',
  id: 'M-TC-1',
  covers: ['M-AC-1'],
  fixtures: ['reset'],
  actor: 'guest',
  steps: [
    { kind: 'apiRequest', operation: 'create-order', as: 'r' },
    { kind: 'assert', assertionIds: ['A1'] },
  ],
  expectations: [{ id: 'E1', text: '返回 200', assert: { id: 'A1', target: { kind: 'http', request: 'r' }, operator: 'status_equals', expected: 200 } }],
};
const scriptedDbCase = (sql: string) => ({
  mode: 'scripted',
  id: 'M-TC-1',
  covers: ['M-AC-1'],
  actor: 'guest',
  steps: [
    { kind: 'dbQuery', sql, as: 'x' },
    { kind: 'assert', assertionIds: ['A1'] },
  ],
  expectations: [{ id: 'E1', text: '行数一致', assert: { id: 'A1', target: { kind: 'db', query: 'x' }, operator: 'row_count_equals', expected: 0 } }],
});
const aiCase = {
  id: 'M-TC-1',
  covers: ['M-AC-1'],
  fixtures: ['reset'],
  actor: 'guest',
  steps: ['下单'],
  expectations: [{ id: 'E1', text: '返回订单号', evidence: ['network'] }],
};

function issuesOf(profile: typeof baseProfile, cases: unknown[]) {
  const result = casesForPlan('M', [clause], profile, []).safeParse(cases);
  expect(result.success).toBe(false);
  if (result.success) throw new Error('预期 parse 失败');
  return result.error.issues;
}

describe('casesForPlan 的 scripted 用例校验', () => {
  it('scripted 用例引用未登记的 api operation 被拒绝', () => {
    const issues = issuesOf(profileWithOp, [{ ...scriptedApiCase, steps: [{ kind: 'apiRequest', operation: 'missing-op', as: 'r' }, { kind: 'assert', assertionIds: ['A1'] }] }]);
    expect(issues).toEqual(expect.arrayContaining([
      expect.objectContaining({ path: [0, 'steps', 0], message: 'api 操作未在 api-catalog 登记：missing-op' }),
    ]));
  });

  it('scripted 用例引用已登记的 api operation 通过', () => {
    const result = casesForPlan('M', [clause], profileWithOp, []).safeParse([scriptedApiCase]);
    expect(result.success).toBe(true);
  });

  it('dbQuery 含非只读语句被拒绝', () => {
    const issues = issuesOf(baseProfile, [scriptedDbCase('DELETE FROM t')]);
    expect(issues).toEqual(expect.arrayContaining([
      expect.objectContaining({ path: [0, 'steps', 0], message: '数据库步骤必须是单条只读语句' }),
    ]));
  });

  it('dbQuery 只读 SELECT 通过', () => {
    const result = casesForPlan('M', [clause], baseProfile, []).safeParse([scriptedDbCase('SELECT * FROM t')]);
    expect(result.success).toBe(true);
  });

  it('ai 形态用例不受 scripted 校验影响', () => {
    const parsed = TestCaseSchema.parse(aiCase);
    const result = casesForPlan('M', [clause], baseProfile, []).safeParse([parsed]);
    expect(result.success).toBe(true);
  });
});
