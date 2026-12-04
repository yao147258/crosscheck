import { CaseResultSchema, RunManifestSchema, RunResultSchema, contentHash, type ArtifactStore, type CaseResult, type ExpectationStatus } from '@crosscheck/core';

export interface FixtureExpectation { expectationId: string; status: ExpectationStatus; reasoning?: string }
export interface FixtureCase { caseId: string; attempt?: number; expectations: FixtureExpectation[]; suggestions?: string[]; drift?: string[]; errors?: string[] }
export interface FixtureRun { runId: string; start: string; status?: 'completed' | 'running' | 'aborted' | 'pending'; cases: FixtureCase[] }

const judgement = (expectationId: string, verdict: 'pass' | 'fail' | 'unclear', reasoning: string) => ({ expectationId, verdict, evidenceIds: [], reasoning });

function expectationResult(item: FixtureExpectation) {
  // UNRESOLVED/ERROR 只能来自确定性求值（scripted 用例），用 deterministic 形态表达。
  if (item.status === 'UNRESOLVED' || item.status === 'ERROR') {
    return {
      expectationId: item.expectationId, determination: 'deterministic' as const, status: item.status,
      engine: { assertionId: `A-${item.expectationId}`, verdict: item.status, evidenceIds: [], detail: item.reasoning ?? `针对 ${item.expectationId} 的确定性求值` },
    };
  }
  const reasoning = item.reasoning ?? `针对 ${item.expectationId} 的判定`;
  const execPass = judgement(item.expectationId, 'pass', reasoning);
  const execFail = judgement(item.expectationId, 'fail', reasoning);
  const execUnclear = judgement(item.expectationId, 'unclear', reasoning);
  const pair = item.status === 'BLOCKED' ? { executor: null, reviewer: null }
    : item.status === 'DISPUTED' ? { executor: execFail, reviewer: execPass }
    : item.status === 'UNCLEAR' ? { executor: execUnclear, reviewer: execPass }
    : item.status === 'FAIL' ? { executor: execFail, reviewer: execFail }
    : { executor: execPass, reviewer: execPass };
  return { expectationId: item.expectationId, determination: 'dual-model' as const, ...pair, status: item.status };
}

const severity: Record<ExpectationStatus, number> = { PASS: 0, UNCLEAR: 1, UNRESOLVED: 1, DISPUTED: 2, ERROR: 3, FAIL: 4, BLOCKED: 4 };
const worstOf = (statuses: ExpectationStatus[]): ExpectationStatus => statuses.reduce((worst, current) => severity[current] > severity[worst] ? current : worst, 'PASS');

/** 直接写入可被 RunStore/报告读取的最小运行工件，不走提交点校验，仅供只读查询测试。 */
export async function writeRunFixture(artifacts: ArtifactStore, run: FixtureRun): Promise<void> {
  const fingerprint = `sha256:${'a'.repeat(64)}`;
  const manifest = RunManifestSchema.parse({ version: 1, runId: run.runId, fingerprint, environment: 'local', selectedCaseIds: [...new Set(run.cases.map((item) => item.caseId))], status: run.status ?? 'completed', start: run.start, end: (run.status ?? 'completed') === 'completed' ? run.start : null });
  const allCases: CaseResult[] = run.cases.map((item) => {
    const expectations = item.expectations.map(expectationResult);
    const status = worstOf(expectations.map((expectation) => expectation.status));
    return CaseResultSchema.parse({
      runId: run.runId, caseId: item.caseId, attempt: item.attempt ?? 1, start: run.start, end: run.start,
      budget: { limits: { steps: 10, tokens: null, minutes: null }, used: { steps: 0, tokens: 0, elapsedMs: 0 }, exhausted: false, reason: null },
      complete: true, status, expectations,
      usage: { inputTokens: 0, outputTokens: 0, pricingKnown: false, cost: null },
      reliability: { attempts: 1, errors: item.errors ?? [] },
      suggestions: item.suggestions ?? [], drift: item.drift ?? [],
    });
  });
  // 真实 results.json 每个用例只保留最高一次尝试；各次尝试写入 attempts 目录。
  const latest = new Map<string, CaseResult>();
  for (const item of allCases) {
    const previous = latest.get(item.caseId);
    if (!previous || item.attempt > previous.attempt) latest.set(item.caseId, item);
  }
  const cases = [...latest.values()];
  const result = RunResultSchema.parse({
    version: 1, manifest, cases,
    status: worstOf(cases.map((item) => item.status)),
    usage: { inputTokens: 0, outputTokens: 0, pricingKnown: false, cost: null },
    budget: { steps: 0, tokens: 0, elapsedMs: 0 },
  });
  const displayCases = run.cases.filter((item, index, all) => all.findIndex((candidate) => candidate.caseId === item.caseId) === index);
  const display = {
    clauses: [{ id: 'M-AC-1', text: '条款原文', source: { file: '需求.md', line: 1, excerpt: '原文' }, status: 'active', notes: '' }],
    cases: displayCases.map((item) => ({ id: item.caseId, covers: ['M-AC-1'], fixtures: [], actor: 'guest', steps: ['执行步骤'], expectations: item.expectations.map((expectation) => ({ id: expectation.expectationId, text: `预期 ${expectation.expectationId} 的文本`, evidence: ['network'] })) })),
  };
  await artifacts.writeJson(`runs/${run.runId}/manifest.json`, manifest);
  await artifacts.writeJson(`runs/${run.runId}/results.json`, result);
  for (const item of allCases) await artifacts.writeJson(`runs/${run.runId}/cases/${item.caseId}/attempts/${item.attempt}/result.json`, item);
  await artifacts.writeJson(`runs/${run.runId}/input.json`, { version: 1, policy: 'plan2-task9-http-db-v1', sourceFingerprint: fingerprint, fingerprint, displayDigest: contentHash(display), display });
}
