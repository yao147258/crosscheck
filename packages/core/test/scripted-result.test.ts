import { describe, expect, it } from 'vitest';
import { CaseResultSchema, ExpectationResultSchema } from '../src/schema/run';

const engineResult = (verdict: 'PASS' | 'FAIL' | 'ERROR' | 'UNRESOLVED') => ({ assertionId: 'A1', verdict, evidenceIds: ['ev1'], detail: '比较 2 与 2' });

describe('ExpectationResult 双形态', () => {
  it('deterministic：status 必须等于 engine.verdict', () => {
    expect(() => ExpectationResultSchema.parse({ expectationId: 'E1', determination: 'deterministic', engine: engineResult('PASS'), status: 'FAIL' })).toThrow();
    expect(ExpectationResultSchema.parse({ expectationId: 'E1', determination: 'deterministic', engine: engineResult('PASS'), status: 'PASS' }).status).toBe('PASS');
  });
  it('deterministic：reviewer 证据不足时 status 必须为 UNRESOLVED', () => {
    const finding = { perAssertion: [{ assertionId: 'A1', evidenceSufficient: false, concern: '证据不足' }], scriptConcerns: [] };
    expect(() => ExpectationResultSchema.parse({ expectationId: 'E1', determination: 'deterministic', engine: engineResult('PASS'), status: 'PASS', reviewFinding: finding })).toThrow();
    expect(ExpectationResultSchema.parse({ expectationId: 'E1', determination: 'deterministic', engine: engineResult('PASS'), status: 'UNRESOLVED', reviewFinding: finding }).status).toBe('UNRESOLVED');
  });
  it('deterministic：不允许出现 DISPUTED/UNCLEAR/BLOCKED 等非 scripted 状态', () => {
    expect(() => ExpectationResultSchema.parse({ expectationId: 'E1', determination: 'deterministic', engine: engineResult('PASS'), status: 'DISPUTED' })).toThrow();
  });
  it('dual-model：现有行为不变', () => {
    const judgement = { expectationId: 'E1', verdict: 'pass' as const, evidenceIds: [], reasoning: 'r' };
    expect(ExpectationResultSchema.parse({ expectationId: 'E1', determination: 'dual-model', executor: judgement, reviewer: judgement, status: 'PASS' }).status).toBe('PASS');
  });
});

describe('CaseResult scripted 字段', () => {
  const base = { runId: 'r1', caseId: 'M01-TC-001', attempt: 1, start: '2026-01-01T00:00:00.000Z', end: '2026-01-01T00:01:00.000Z', budget: { limits: { steps: 60, tokens: 400000, minutes: 10 }, used: { steps: 1, tokens: 1, elapsedMs: 1000 }, exhausted: false, reason: null }, usage: { inputTokens: 0, outputTokens: 0, pricingKnown: true, cost: 0 }, reliability: { attempts: 0, errors: [] }, suggestions: [], drift: [] };
  it('接受 mode/stepErrors 并校验 scripted 用例带步骤失败时状态至少 ERROR', () => {
    const expectations = [{ expectationId: 'E1', determination: 'deterministic', engine: engineResult('UNRESOLVED'), status: 'UNRESOLVED' }];
    const caseResult = { ...base, complete: true, status: 'UNRESOLVED', expectations, mode: 'scripted', stepErrors: [{ step: 1, kind: 'browser', message: '定位器失效' }] };
    expect(CaseResultSchema.parse(caseResult).mode).toBe('scripted');
    expect(() => CaseResultSchema.parse({ ...caseResult, status: 'PASS', expectations: [{ expectationId: 'E1', determination: 'deterministic', engine: engineResult('PASS'), status: 'PASS' }] })).toThrow();
  });
});
