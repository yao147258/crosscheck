import { describe, expect, it } from 'vitest';
import { CaseResultSchema } from '../src/index';

const time = '2026-12-04T00:00:00.000Z';
/** scripted 用例最小合法结果：全 UNRESOLVED 预期 + 步骤失败记录 */
function scriptedResult(status: 'ERROR' | 'UNRESOLVED') {
  return {
    runId: 'run-1', caseId: 'M01-TC-1', attempt: 1, start: time, end: time,
    budget: { limits: { steps: 10, tokens: 100, minutes: 1 }, used: { steps: 1, tokens: 2, elapsedMs: 3 }, exhausted: false, reason: null },
    complete: true, status,
    expectations: [{
      expectationId: 'E1', determination: 'deterministic' as const,
      engine: { assertionId: 'A1', verdict: 'UNRESOLVED' as const, evidenceIds: [], detail: '观测点未执行' },
      status: 'UNRESOLVED' as const,
    }],
    mode: 'scripted' as const,
    stepErrors: [{ step: 0, kind: 'browser', message: '步骤失败' }],
    usage: { inputTokens: 1, outputTokens: 2, pricingKnown: false as const, cost: null },
    reliability: { attempts: 1, errors: [] }, suggestions: [], drift: [],
  };
}

describe('scripted 用例状态的步骤失败约束', () => {
  it('步骤失败且无预期级 ERROR 时用例状态必须合成 ERROR，parse 通过', () => {
    const parsed = CaseResultSchema.parse(scriptedResult('ERROR'));
    expect(parsed.status).toBe('ERROR');
  });
  it('同样数据把状态写成 UNRESOLVED 必须被拒绝（步骤失败至少 ERROR）', () => {
    expect(() => CaseResultSchema.parse(scriptedResult('UNRESOLVED'))).toThrow();
  });
});
