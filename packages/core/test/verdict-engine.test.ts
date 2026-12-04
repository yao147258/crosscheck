// packages/core/test/verdict-engine.test.ts
import { describe, expect, it } from 'vitest';
import { evaluateAssertion, readJsonPath } from '../src/verdict/engine';

const element = (o: Partial<{ exists: boolean; visible: boolean; text: string | null }> = {}) => ({ ok: true as const, value: { kind: 'element' as const, exists: true, visible: true, text: '2', ...o } });
const at = (a: any, attempt: any, ids: string[] = ['ev1']) => evaluateAssertion(a, attempt, ids);
const badge = (operator: string, expected?: string | number) => ({ id: 'A1', target: { kind: 'element', locator: { strategy: 'css', value: '.badge' } }, operator, ...(expected !== undefined ? { expected } : {}) } as any);

describe('Verdict Engine 求值', () => {
  it('assert 步未执行 → UNRESOLVED', () => {
    expect(at(badge('text_equals', '2'), undefined).verdict).toBe('UNRESOLVED');
  });
  it('观测动作失败 → ERROR', () => {
    expect(at(badge('text_equals', '2'), { ok: false, reason: '页面采证失败' }).verdict).toBe('ERROR');
  });
  it('text_equals 相等 PASS、不等 FAIL', () => {
    expect(at(badge('text_equals', '2'), element()).verdict).toBe('PASS');
    expect(at(badge('text_equals', '3'), element()).verdict).toBe('FAIL');
  });
  it('text_contains/text_matches 按语义比较', () => {
    expect(at(badge('text_contains', '订单'), element({ text: '订单已创建' })).verdict).toBe('PASS');
    expect(at(badge('text_matches', '^订单\\d+$'), element({ text: '订单123' })).verdict).toBe('PASS');
    expect(at(badge('text_matches', '^订单\\d+$'), element({ text: '订单abc' })).verdict).toBe('FAIL');
  });
  it('exists/visible 只看布尔且不需要文本', () => {
    expect(at(badge('exists'), element({ text: null })).verdict).toBe('PASS');
    expect(at(badge('exists'), element({ exists: false })).verdict).toBe('FAIL');
    expect(at(badge('visible'), element({ visible: false })).verdict).toBe('FAIL');
  });
  it('需要文本但观测文本缺失 → UNRESOLVED（不是 FAIL）', () => {
    expect(at(badge('text_equals', '2'), element({ text: null })).verdict).toBe('UNRESOLVED');
  });
  it('target.kind 与观测形态不匹配 → UNRESOLVED', () => {
    const dbObs = { ok: true as const, value: { kind: 'db' as const, rows: [], truncated: false } };
    expect(at(badge('text_equals', '2'), dbObs).verdict).toBe('UNRESOLVED');
  });
  it('url 算子', () => {
    const url = (u: string) => ({ ok: true as const, value: { kind: 'url' as const, url: u } });
    expect(at({ id: 'A1', target: { kind: 'url' }, operator: 'url_contains', expected: '/login' } as any, url('http://x/login')).verdict).toBe('PASS');
    expect(at({ id: 'A1', target: { kind: 'url' }, operator: 'url_matches', expected: '^http://x/orders/\\d+$' } as any, url('http://x/orders/7')).verdict).toBe('PASS');
  });
  it('http 算子：status/json', () => {
    const http = (status: number, json: unknown) => ({ ok: true as const, value: { kind: 'http' as const, status, json } });
    expect(at({ id: 'A1', target: { kind: 'http', request: 'r' }, operator: 'status_equals', expected: 200 } as any, http(200, null)).verdict).toBe('PASS');
    // 勘误：brief 此处写 FAIL，但取值 't1' 与 expected 't1' 相等，json_equals 应判 PASS（不等值才 FAIL）
    expect(at({ id: 'A1', target: { kind: 'http', request: 'r', query: '$.data.token' }, operator: 'json_equals', expected: 't1' } as any, http(200, { data: { token: 't1' } })).verdict).toBe('PASS');
    expect(at({ id: 'A1', target: { kind: 'http', request: 'r', query: '$.data.token' }, operator: 'json_equals', expected: 't1' } as any, http(200, { data: { token: 't2' } })).verdict).toBe('FAIL');
    expect(at({ id: 'A1', target: { kind: 'http', request: 'r', query: '$.data.token' }, operator: 'json_equals', expected: 't1' } as any, http(200, null)).verdict).toBe('UNRESOLVED');
    expect(at({ id: 'A1', target: { kind: 'http', request: 'r', query: '$.msg' }, operator: 'json_contains', expected: '成功' } as any, http(200, { msg: '创建成功啦' })).verdict).toBe('PASS');
  });
  it('db 算子：行数与单元格', () => {
    const db = (rows: Record<string, unknown>[], truncated = false) => ({ ok: true as const, value: { kind: 'db' as const, rows, truncated } });
    expect(at({ id: 'A1', target: { kind: 'db', query: 'q' }, operator: 'row_count_equals', expected: 2 } as any, db([{ a: 1 }, { a: 2 }])).verdict).toBe('PASS');
    expect(at({ id: 'A1', target: { kind: 'db', query: 'q', column: 'a' }, operator: 'value_equals', expected: '2' } as any, db([{ a: 2 }])).verdict).toBe('PASS');
    expect(at({ id: 'A1', target: { kind: 'db', query: 'q', column: 'a' }, operator: 'value_equals', expected: '2' } as any, db([{ a: 2 }], true)).verdict).toBe('UNRESOLVED');
    expect(at({ id: 'A1', target: { kind: 'db', query: 'q', column: 'missing' }, operator: 'value_equals', expected: '2' } as any, db([{ a: 2 }])).verdict).toBe('UNRESOLVED');
  });
});

describe('readJsonPath', () => {
  it('支持点路径与数组下标', () => {
    const v = { a: { b: [{ c: 'x' }] } };
    expect(readJsonPath(v, '$.a.b[0].c')).toEqual({ found: true, value: 'x' });
    expect(readJsonPath(v, '$.a.missing')).toEqual({ found: false, value: undefined });
  });
});

describe('deriveDeterministicStatus', () => {
  it('reviewer 证据不足降级为 UNRESOLVED，否则取 engine.verdict', async () => {
    const { deriveDeterministicStatus } = await import('../src/verdict/engine');
    const engine = { assertionId: 'A1', verdict: 'FAIL' as const, evidenceIds: [], detail: '' };
    expect(deriveDeterministicStatus(engine)).toBe('FAIL');
    expect(deriveDeterministicStatus(engine, { perAssertion: [{ assertionId: 'A1', evidenceSufficient: false }], scriptConcerns: [] })).toBe('UNRESOLVED');
    expect(deriveDeterministicStatus(engine, { perAssertion: [{ assertionId: 'A1', evidenceSufficient: true }], scriptConcerns: [] })).toBe('FAIL');
  });
});
