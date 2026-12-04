import {
  checkReadonlySql,
  evaluateAssertion,
  type Assertion,
  type EngineResult,
  type Observation,
  type ObservationAttempt,
  type ScriptedTestCase,
  type Step,
} from '@crosscheck/core';
import {
  BrowserOperationError,
  DbOperationError,
  HttpResponseUnavailableError,
  HttpOperationError,
  type BrowserHost,
  type EvidenceMeta,
  type EvidenceStore,
  type HttpClientFacade,
  type PostgresReader,
} from '@crosscheck/tools';

/**
 * 脚本解释器宿主依赖（§4.1）：browser/client/reader/store 与 run-case 的宿主对象同一套，
 * 正常执行零模型参与；check/audit/nextMeta 复用 run-case 现有机制。
 */
export interface InterpreterDeps {
  browser: BrowserHost;
  /** 与 executor http 工具同一套认证后客户端（HttpClientFacade）；解释器只调用 request */
  client: HttpClientFacade;
  reader: PostgresReader;
  store: EvidenceStore;
  baseURL: string;
  /** api-catalog 已登记操作的子集：名称 → 环境/方法/路径 */
  operations: Record<string, { environment: string; method: string; path: string }>;
  /** 预算/中断门禁，与 run-case 现有 check 语义一致；失败属于中断路径而非步骤失败 */
  check: () => void;
  signal: AbortSignal;
  /** 复用 run-case 现有 audit：trace、脱敏、证据登记全部不变 */
  audit: <T>(type: string, input: unknown, work: () => Promise<T>) => Promise<T>;
  nextMeta: () => EvidenceMeta;
  /** 受限修复回合；返回是否恢复。缺省表示不修复。 */
  repair?: (ctx: { stepIndex: number; step: Step; error: string }) => Promise<boolean>;
}

export interface StepError { step: number; kind: string; message: string }

export interface ScriptRun {
  /** expectationId → 求值记录；未被已执行 assert 步覆盖的断言不在此表 → 调用方按 UNRESOLVED 处理 */
  engine: Map<string, EngineResult>;
  stepErrors: StepError[];
}

const messageOf = (error: unknown, fallback: string): string => (error instanceof Error ? error.message : fallback);

/** 取消属于中断路径：任何工具的 cancelled 错误都不算步骤失败，必须上抛（不得吞掉） */
const isCancelled = (error: unknown): boolean =>
  (error instanceof BrowserOperationError || error instanceof DbOperationError || error instanceof HttpOperationError) && error.kind === 'cancelled';

/** 步骤失败的分类：工具操作错误取其 kind，其余宿主异常统一记 'step' */
const kindOf = (error: unknown): string =>
  error instanceof BrowserOperationError || error instanceof DbOperationError || error instanceof HttpOperationError ? error.kind : 'step';

type HttpObservation = Extract<Observation, { kind: 'http' }>;
type DbObservation = Extract<Observation, { kind: 'db' }>;

/**
 * 结构化脚本解释器：逐步驱动 BrowserHost/HttpClient/PostgresReader 执行 scripted 用例，
 * assert 步对每条断言采集观察值并即时交确定性 engine 求值（§5.2，模型永远不参与）。
 * 步骤失败可修复（仅 BrowserOperationError kind 'browser'）→ 修复回合后重试一次；
 * 不可修复 → 记 stepErrors、best-effort 继续。中断（取消/预算门禁）不属于步骤失败，向上抛出。
 */
export async function runScript(tc: ScriptedTestCase, deps: InterpreterDeps, options: { repairEpisodes: number }): Promise<ScriptRun> {
  const engine = new Map<string, EngineResult>();        // expectationId → 求值结果
  const attempt = new Map<string, ObservationAttempt>(); // 断言 id → 观测尝试
  const evidence = new Map<string, string[]>();          // 断言 id → 关联证据
  const requests = new Map<string, { status: number; body: unknown; evidenceIds: string[] }>(); // as → HTTP 响应
  const queries = new Map<string, { rows: Record<string, unknown>[]; truncated: boolean; evidenceIds: string[] }>(); // as → 查询结果
  const stepErrors: StepError[] = [];
  let repairUsed = 0;

  // 断言级隔离：求值本身抛出的任何异常都不得未捕获冒出，按 { ok:false, reason } → ERROR 路径处理
  const evaluateOne = (expectationId: string, assertion: Assertion, evidenceIds: string[]): void => {
    const assertionId = assertion.id;
    try {
      engine.set(expectationId, evaluateAssertion(assertion, attempt.get(assertionId), evidenceIds));
    } catch (error) {
      engine.set(expectationId, evaluateAssertion(assertion, { ok: false, reason: messageOf(error, '断言求值失败') }, evidenceIds));
    }
  };

  const attemptStep = async (index: number, step: Step): Promise<void> => {
    deps.check();
    switch (step.kind) {
      case 'navigate':
        await deps.audit(`step.${index}.navigate`, { url: step.url }, () =>
          deps.browser.perform({ kind: 'navigate', url: new URL(step.url, deps.baseURL).href }, deps.nextMeta(), deps.signal));
        break;
      case 'click':
        await deps.audit(`step.${index}.click`, { locator: step.locator }, () =>
          deps.browser.perform({ kind: 'click', locator: step.locator }, deps.nextMeta(), deps.signal));
        break;
      case 'fill': {
        // env 值由 BrowserHost 解析并登记秘密，解释器不经手明文
        const action = step.value !== undefined
          ? { kind: 'fill' as const, locator: step.locator, value: step.value }
          : { kind: 'fill' as const, locator: step.locator, env: step.env! };
        await deps.audit(`step.${index}.fill`, { locator: step.locator }, () =>
          deps.browser.perform(action, deps.nextMeta(), deps.signal));
        break;
      }
      case 'wait':
        await deps.audit(`step.${index}.wait`, { locator: step.locator, ms: step.ms }, async () => {
          if (step.locator) return deps.browser.perform({ kind: 'wait', locator: step.locator, state: 'visible' }, deps.nextMeta(), deps.signal);
          if (step.ms === undefined) throw new Error('wait 步必须指定 locator 或 ms');
          // 纯等待：可被中断信号打断，不打断也会在 ms 后自然结束
          await new Promise<void>(resolve => {
            const timer = setTimeout(resolve, step.ms!);
            deps.signal.addEventListener('abort', () => { clearTimeout(timer); resolve(); }, { once: true });
          });
          return { evidenceIds: [], summary: { kind: 'wait' } };
        });
        break;
      case 'apiRequest': {
        const op = step.operation !== undefined ? deps.operations[step.operation] : undefined;
        if (step.operation !== undefined && !op) throw new Error(`api 操作未在 api-catalog 登记：${step.operation}`);
        const url = op ? new URL(op.path, deps.baseURL).href : new URL(step.url!, deps.baseURL).href;
        const method = op?.method ?? step.method ?? 'GET';
        const result = await deps.audit(`step.${index}.apiRequest`, { url, method }, () =>
          deps.client.request({
            url,
            method,
            ...(step.body === undefined ? {} : { body: JSON.stringify(step.body) }),
            signal: deps.signal,
          }, deps.nextMeta()));
        requests.set(step.as, { status: result.summary.status, body: null, evidenceIds: result.evidenceIds });
        // 响应 JSON 从证据读回：readHttpResponse 只认响应证据记录，逐个尝试
        for (const id of result.evidenceIds) {
          try {
            const response = await deps.store.readHttpResponse(id);
            requests.set(step.as, { status: response.status, body: response.body, evidenceIds: result.evidenceIds });
            break;
          } catch (error) {
            // 只吞"非响应证据记录"（混合证据列表逐个尝试）；宿主级存储异常照常传播为步骤失败
            if (!(error instanceof HttpResponseUnavailableError)) throw error;
          }
        }
        break;
      }
      case 'dbQuery': {
        const checked = checkReadonlySql(step.sql, { parameterCount: 0 });
        if (!checked.ok) throw new Error(`数据库步骤必须是单条只读语句：${checked.reason}`);
        const result = await deps.audit(`step.${index}.dbQuery`, { sql: step.sql }, () =>
          deps.reader.query({ sql: step.sql }, deps.nextMeta(), deps.signal));
        queries.set(step.as, { rows: result.rows, truncated: result.truncated, evidenceIds: result.evidenceIds });
        break;
      }
      case 'assert': {
        for (const assertionId of step.assertionIds) {
          const expectation = tc.expectations.find(e => e.assert.id === assertionId);
          if (!expectation) throw new Error(`断言 ${assertionId} 没有对应预期`);
          const assertion = expectation.assert;
          const ids = evidence.get(assertionId) ?? [];
          try {
            // 每条断言的观测独立走 audit（trace 有观测事件；meta 在 work 内逐条新建，不留孤立 actionId）
            if (assertion.target.kind === 'element') {
              // 闭包内使用收窄后的解构常量（TS 不在闭包中保留属性收窄）
              const { locator } = assertion.target;
              await deps.audit(`step.${index}.assert.${assertionId}`, { locator }, async () => {
                const observed = await deps.browser.observeElement(locator, deps.nextMeta(), deps.signal);
                evidence.set(assertionId, [...ids, ...observed.evidenceIds]);
                attempt.set(assertionId, { ok: true, value: observed.observation });
                return observed;
              });
            } else if (assertion.target.kind === 'url') {
              await deps.audit(`step.${index}.assert.${assertionId}`, { observe: 'url' }, async () => {
                const observed = await deps.browser.observeUrl(deps.nextMeta(), deps.signal);
                evidence.set(assertionId, [...ids, ...observed.evidenceIds]);
                attempt.set(assertionId, { ok: true, value: observed.observation });
                return observed;
              });
            } else if (assertion.target.kind === 'http') {
              const { request } = assertion.target;
              await deps.audit(`step.${index}.assert.${assertionId}`, { request }, async () => {
                const response = requests.get(request);
                if (response) {
                  const json = typeof response.body === 'object' && response.body !== null ? response.body as HttpObservation['json'] : null;
                  attempt.set(assertionId, { ok: true, value: { kind: 'http', status: response.status, json } });
                }
                // 观测点未建立（前序 apiRequest 步失败或不存在）→ 不设 attempt，求值为 UNRESOLVED
                evidence.set(assertionId, [...ids, ...response?.evidenceIds ?? []]);
                return response ?? null;
              });
            } else {
              const { query: queryName, column } = assertion.target;
              await deps.audit(`step.${index}.assert.${assertionId}`, { query: queryName, column }, async () => {
                const query = queries.get(queryName);
                if (query) {
                  attempt.set(assertionId, { ok: true, value: { kind: 'db', rows: query.rows as DbObservation['rows'], truncated: query.truncated } });
                }
                // 观测点未建立（前序 dbQuery 步失败或不存在）→ 求值为 UNRESOLVED
                evidence.set(assertionId, [...ids, ...query?.evidenceIds ?? []]);
                return query ?? null;
              });
            }
          } catch (error) {
            // 取消属于中断路径，不得吞掉；其余观测失败按 { ok:false, reason } → ERROR
            if (isCancelled(error) || deps.signal.aborted) throw error;
            attempt.set(assertionId, { ok: false, reason: messageOf(error, '观测失败') });
          }
          evaluateOne(expectation.id, assertion, evidence.get(assertionId) ?? []);
        }
        break;
      }
    }
  };

  for (let index = 0; index < tc.steps.length; index++) {
    const step = tc.steps[index]!;
    // 门禁失败（中断/预算耗尽）不是步骤失败：在 try 之外直接上抛，由调用方按既有中断语义处理
    deps.check();
    try {
      await attemptStep(index, step);
    } catch (error) {
      // 中断路径（取消/外部信号）不吞：直接上抛，由调用方按既有中断语义处理
      if (isCancelled(error) || deps.signal.aborted) throw error;
      const repairable = error instanceof BrowserOperationError && error.kind === 'browser';
      if (!repairable) {
        // 不可修复（HTTP/DB 错误、宿主异常）：记 stepErrors，best-effort 继续后续步骤
        stepErrors.push({ step: index, kind: kindOf(error), message: messageOf(error, '步骤失败') });
        continue;
      }
      // 修复回合：每用例最多 repairEpisodes 次；恢复后仅重试当前步一次
      let recovered = false;
      while (repairUsed < options.repairEpisodes && !recovered) {
        repairUsed++;
        try {
          recovered = deps.repair ? await deps.repair({ stepIndex: index, step, error: messageOf(error, '步骤失败') }) : false;
        } catch (repairError) {
          // 与主循环中断语义对齐：修复回合被取消不是"未恢复"，必须向上抛出；其余异常视为该回合未恢复
          if (isCancelled(repairError) || deps.signal.aborted) throw repairError;
          recovered = false;
        }
      }
      if (!recovered) {
        stepErrors.push({ step: index, kind: 'browser', message: messageOf(error, '步骤失败') });
        continue;
      }
      try {
        await attemptStep(index, step);
      } catch (retryError) {
        if (isCancelled(retryError) || deps.signal.aborted) throw retryError;
        stepErrors.push({ step: index, kind: kindOf(retryError), message: messageOf(retryError, '步骤重试失败') });
      }
    }
  }
  // 未被任何已执行 assert 步覆盖到的断言（理论上 schema 已挡）保持缺省：engine 里不留项 → 调用方按 UNRESOLVED 处理
  return { engine, stepErrors };
}
