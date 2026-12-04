import { describe, expect, it } from 'vitest';
import { mergeDeterministicResults } from '../src/scripted-review';
import type { ScriptedTestCase } from '@crosscheck/core';

const scriptedCase: ScriptedTestCase = {
  mode: 'scripted', id: 'M01-TC-001', covers: ['M01-AC-001'], actor: 'buyer', fixtures: [],
  steps: [{ kind: 'navigate', url: '/cart' }, { kind: 'assert', assertionIds: ['A1'] }],
  expectations: [
    { id: 'E1', text: '角标为 2', assert: { id: 'A1', target: { kind: 'element', locator: { strategy: 'css', value: '.badge' } }, operator: 'text_equals', expected: '2' } },
    { id: 'E2', text: '下单返回 200', assert: { id: 'A2', target: { kind: 'http', request: 'order' }, operator: 'status_equals', expected: 200 } },
    { id: 'E3', text: '订单数为 1', assert: { id: 'A3', target: { kind: 'db', query: 'orders', column: 'n' }, operator: 'value_equals', expected: '1' } },
  ],
};
const engine = (assertionId: string, verdict: 'PASS' | 'FAIL' | 'ERROR' | 'UNRESOLVED') => ({ assertionId, verdict, evidenceIds: [], detail: '' });

describe('确定性结果合并', () => {
  it('无步骤失败时用例状态取预期最严重', () => {
    const merged = mergeDeterministicResults(scriptedCase, new Map([['E1', engine('A1', 'PASS')], ['E2', engine('A2', 'FAIL')]]), undefined, []);
    expect(merged.status).toBe('FAIL');
  });
  it('步骤失败使状态至少 ERROR（即使全部 PASS）', () => {
    const merged = mergeDeterministicResults(scriptedCase, new Map([['E1', engine('A1', 'PASS')]]), undefined, [{ step: 0, kind: 'browser', message: 'x' }]);
    expect(merged.status).toBe('ERROR');
  });
  it('reviewer 证据不足把该预期降为 UNRESOLVED', () => {
    const finding = { perAssertion: [{ assertionId: 'A1', evidenceSufficient: false }], scriptConcerns: [] };
    const merged = mergeDeterministicResults(scriptedCase, new Map([['E1', engine('A1', 'PASS')]]), finding, []);
    expect(merged.expectations[0]!.status).toBe('UNRESOLVED');
  });
  it('engine 缺失的预期兜底为 UNRESOLVED 求值记录', () => {
    const merged = mergeDeterministicResults(scriptedCase, new Map(), undefined, []);
    expect(merged.expectations[0]!.status).toBe('UNRESOLVED');
    expect(merged.expectations[0]!.engine.verdict).toBe('UNRESOLVED');
  });
});
