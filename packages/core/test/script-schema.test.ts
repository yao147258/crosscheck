import { describe, expect, it } from 'vitest';
import { AssertionSchema, ScriptedExpectationSchema, StepSchema } from '../src/schema/script';
import { TestCaseSchema } from '../src/schema/artifacts';

describe('断言 DSL', () => {
  it('接受合法的 element 文本断言', () => {
    const parsed = AssertionSchema.parse({
      id: 'A1',
      target: { kind: 'element', locator: { strategy: 'css', value: '.cart-badge' } },
      operator: 'text_equals',
      expected: '2',
    });
    expect(parsed.operator).toBe('text_equals');
  });
  it('拒绝断言 id 不符合 A数字 形态', () => {
    expect(() => AssertionSchema.parse({ id: 'X1', target: { kind: 'url' }, operator: 'url_contains', expected: '/login' })).toThrow();
  });
  it('存在类算子不能带 expected', () => {
    expect(() => AssertionSchema.parse({ id: 'A1', target: { kind: 'element', locator: { strategy: 'css', value: '.x' } }, operator: 'exists', expected: 'y' })).toThrow();
  });
  it('文本算子必须带字符串 expected', () => {
    expect(() => AssertionSchema.parse({ id: 'A1', target: { kind: 'element', locator: { strategy: 'css', value: '.x' } }, operator: 'text_equals', expected: 2 })).toThrow();
  });
  it('status_equals 的 expected 必须是数字', () => {
    expect(() => AssertionSchema.parse({ id: 'A1', target: { kind: 'http', request: 'r1' }, operator: 'status_equals', expected: '200' })).toThrow();
  });
  it('json 算子必须提供 query（jsonpath）', () => {
    expect(() => AssertionSchema.parse({ id: 'A1', target: { kind: 'http', request: 'r1' }, operator: 'json_equals', expected: 'ok' })).toThrow();
  });
  it('value_equals 必须提供 column', () => {
    expect(() => AssertionSchema.parse({ id: 'A1', target: { kind: 'db', query: 'q1' }, operator: 'value_equals', expected: 'a' })).toThrow();
  });
  it('text_matches 的 expected 必须是可编译正则', () => {
    expect(AssertionSchema.parse({ id: 'A1', target: { kind: 'element', locator: { strategy: 'css', value: '.x' } }, operator: 'text_matches', expected: '^订单\\d+$' }).operator).toBe('text_matches');
    expect(() => AssertionSchema.parse({ id: 'A1', target: { kind: 'element', locator: { strategy: 'css', value: '.x' } }, operator: 'text_matches', expected: '([' })).toThrow();
  });
});

describe('步骤 DSL', () => {
  it('接受 fill 且 value 与 env 二选一', () => {
    expect(StepSchema.parse({ kind: 'fill', locator: { strategy: 'css', value: '#u' }, value: 'a' }).kind).toBe('fill');
    expect(() => StepSchema.parse({ kind: 'fill', locator: { strategy: 'css', value: '#u' } })).toThrow();
    expect(() => StepSchema.parse({ kind: 'fill', locator: { strategy: 'css', value: '#u' }, value: 'a', env: 'PASS' })).toThrow();
  });
  it('wait 必须且只能指定 locator 或 ms', () => {
    expect(() => StepSchema.parse({ kind: 'wait' })).toThrow();
    expect(() => StepSchema.parse({ kind: 'wait', locator: { strategy: 'css', value: '.x' }, ms: 100 })).toThrow();
    expect(StepSchema.parse({ kind: 'wait', ms: 500 }).kind).toBe('wait');
  });
  it('apiRequest 必须带 as 引用名且 operation/url 二选一', () => {
    expect(StepSchema.parse({ kind: 'apiRequest', operation: '创建订单', as: 'order' }).kind).toBe('apiRequest');
    expect(() => StepSchema.parse({ kind: 'apiRequest', as: 'order' })).toThrow();
    expect(() => StepSchema.parse({ kind: 'apiRequest', url: '/a', as: 'Order' })).toThrow();
  });
  it('dbQuery 必须带合法 as', () => {
    expect(StepSchema.parse({ kind: 'dbQuery', sql: 'SELECT 1', as: 'rows' }).kind).toBe('dbQuery');
    expect(() => StepSchema.parse({ kind: 'dbQuery', sql: 'SELECT 1', as: '1x' })).toThrow();
  });
  it('assert 步必须引用至少一条断言 id', () => {
    expect(() => StepSchema.parse({ kind: 'assert', assertionIds: [] })).toThrow();
    expect(StepSchema.parse({ kind: 'assert', assertionIds: ['A1'] }).kind).toBe('assert');
  });
});

describe('scripted 预期', () => {
  it('text 保留人读意图，assert 为唯一断言', () => {
    const parsed = ScriptedExpectationSchema.parse({
      id: 'E1', text: '购物车角标数量为 2',
      assert: { id: 'A1', target: { kind: 'element', locator: { strategy: 'css', value: '.badge' } }, operator: 'text_equals', expected: '2' },
    });
    expect(parsed.assert.id).toBe('A1');
  });
});

describe('TestCase 双形态', () => {
  const aiCase = {
    id: 'M01-TC-001', covers: ['M01-AC-001'], actor: 'buyer',
    steps: ['打开首页'], expectations: [{ id: 'E1', text: '首页可访问', evidence: ['screenshot'] }],
  };
  it('旧形态（无 mode 字段）解析为 ai 且补上 mode', () => {
    const parsed = TestCaseSchema.parse(aiCase);
    expect(parsed.mode).toBe('ai');
  });
  it('scripted 用例：断言被恰一个 assert 步引用', () => {
    const scripted = {
      mode: 'scripted', id: 'M01-TC-002', covers: ['M01-AC-001'], actor: 'buyer',
      steps: [
        { kind: 'navigate', url: '/cart' },
        { kind: 'assert', assertionIds: ['A1'] },
      ],
      expectations: [{ id: 'E1', text: '角标为 2', assert: { id: 'A1', target: { kind: 'element', locator: { strategy: 'css', value: '.badge' } }, operator: 'text_equals', expected: '2' } }],
    };
    expect(TestCaseSchema.parse(scripted).mode).toBe('scripted');
  });
  it('scripted 用例：断言被两个 assert 步引用即拒绝', () => {
    const base = {
      mode: 'scripted', id: 'M01-TC-003', covers: ['M01-AC-001'], actor: 'buyer',
      steps: [{ kind: 'navigate', url: '/' }, { kind: 'assert', assertionIds: ['A1'] }, { kind: 'assert', assertionIds: ['A1'] }],
      expectations: [{ id: 'E1', text: 'x', assert: { id: 'A1', target: { kind: 'url' }, operator: 'url_contains', expected: '/' } }],
    };
    expect(() => TestCaseSchema.parse(base)).toThrow(/恰一个/);
  });
  it('scripted 用例：assert 引用未定义的断言 id 即拒绝', () => {
    const base = {
      mode: 'scripted', id: 'M01-TC-004', covers: ['M01-AC-001'], actor: 'buyer',
      steps: [{ kind: 'navigate', url: '/' }, { kind: 'assert', assertionIds: ['A2'] }],
      expectations: [{ id: 'E1', text: 'x', assert: { id: 'A1', target: { kind: 'url' }, operator: 'url_contains', expected: '/' } }],
    };
    expect(() => TestCaseSchema.parse(base)).toThrow();
  });
  it('scripted 用例：步骤引用名重复即拒绝', () => {
    const base = {
      mode: 'scripted', id: 'M01-TC-005', covers: ['M01-AC-001'], actor: 'buyer',
      steps: [
        { kind: 'dbQuery', sql: 'SELECT 1', as: 'a' },
        { kind: 'dbQuery', sql: 'SELECT 2', as: 'a' },
        { kind: 'assert', assertionIds: ['A1'] },
      ],
      expectations: [{ id: 'E1', text: 'x', assert: { id: 'A1', target: { kind: 'db', query: 'a', column: 'c' }, operator: 'value_equals', expected: '1' } }],
    };
    expect(() => TestCaseSchema.parse(base)).toThrow();
  });
});
