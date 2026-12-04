import { describe, expect, it } from 'vitest';
import { runScript, type InterpreterDeps } from '../src/script-interpreter';
import type { ScriptedTestCase } from '@crosscheck/core';
import { BrowserOperationError, DbOperationError, HttpResponseUnavailableError, HttpOperationError } from '@crosscheck/tools';

// 全部假 deps：不启动真实浏览器/HTTP/DB，不用模型；repair 直接给假函数。
let seq = 0;
const nextMeta = () => ({ actionId: `a-${++seq}`, phase: 'execution' as const });

const defaultBrowser = {
  perform: async (action: { kind: string }) => ({ evidenceIds: ['ev-action'], summary: { kind: action.kind } }),
  observeElement: async () => ({ evidenceIds: ['ev-element'], observation: { kind: 'element', exists: true, visible: true, text: '2' } }),
  observeUrl: async () => ({ evidenceIds: [], observation: { kind: 'url', url: 'https://app.test/cart' } }),
};
const defaultClient = { request: async () => ({ summary: { status: 200, url: 'https://app.test/api/orders' }, evidenceIds: ['ev-http'] }) };
const defaultReader = { query: async () => ({ rows: [{ n: 1 }], truncated: false, notice: '', evidenceIds: ['ev-db'] }) };
const defaultStore = { readHttpResponse: async () => ({ status: 200, body: { ok: true } }) };

const makeDeps = (overrides: Record<string, unknown> = {}): InterpreterDeps => ({
  browser: defaultBrowser,
  client: defaultClient,
  reader: defaultReader,
  store: defaultStore,
  baseURL: 'https://app.test',
  operations: { 'create-order': { environment: 'test', method: 'POST', path: '/api/orders' } },
  check: () => {},
  signal: new AbortController().signal,
  audit: async <T,>(_type: string, _input: unknown, work: () => Promise<T>) => work(),
  nextMeta,
  ...overrides,
} as unknown as InterpreterDeps);

const scriptedCase: ScriptedTestCase = {
  mode: 'scripted', id: 'M01-TC-001', covers: ['M01-AC-001'], actor: 'buyer', fixtures: [],
  steps: [
    { kind: 'navigate', url: '/cart' },
    { kind: 'apiRequest', operation: 'create-order', as: 'order' },
    { kind: 'dbQuery', sql: 'SELECT count(*)::int AS n FROM orders', as: 'orders' },
    { kind: 'assert', assertionIds: ['A1', 'A2', 'A3'] },
  ],
  expectations: [
    { id: 'E1', text: '角标为 2', assert: { id: 'A1', target: { kind: 'element', locator: { strategy: 'css', value: '.badge' } }, operator: 'text_equals', expected: '2' } },
    { id: 'E2', text: '下单返回 200', assert: { id: 'A2', target: { kind: 'http', request: 'order' }, operator: 'status_equals', expected: 200 } },
    { id: 'E3', text: '订单数为 1', assert: { id: 'A3', target: { kind: 'db', query: 'orders', column: 'n' }, operator: 'value_equals', expected: '1' } },
  ],
};

const jsonCase: ScriptedTestCase = {
  mode: 'scripted', id: 'M01-TC-002', covers: ['M01-AC-001'], actor: 'buyer', fixtures: [],
  steps: [
    { kind: 'apiRequest', operation: 'create-order', as: 'order' },
    { kind: 'assert', assertionIds: ['A1', 'A2'] },
  ],
  expectations: [
    { id: 'E1', text: '响应 ok 为 true', assert: { id: 'A1', target: { kind: 'http', request: 'order', query: '$.ok' }, operator: 'json_equals', expected: 'true' } },
    { id: 'E2', text: '响应 ok 为 false', assert: { id: 'A2', target: { kind: 'http', request: 'order', query: '$.ok' }, operator: 'json_equals', expected: 'false' } },
  ],
};

describe('脚本解释器 runScript', () => {
  it('全部步骤成功时逐断言产出 PASS', async () => {
    const auditTypes: string[] = [];
    // 记录每个动作实际收到的 meta，验证逐动作/逐断言独立分配
    const seenMetas: string[] = [];
    const record = (meta: { actionId: string }) => seenMetas.push(meta.actionId);
    const browser = {
      ...defaultBrowser,
      perform: async (action: { kind: string }, meta: { actionId: string }) => { record(meta); return defaultBrowser.perform(action); },
      observeElement: async (_locator: unknown, meta: { actionId: string }) => { record(meta); return defaultBrowser.observeElement(); },
    };
    const client = { request: async (_input: unknown, meta: { actionId: string }) => { record(meta); return defaultClient.request(); } };
    const reader = { query: async (_input: unknown, meta: { actionId: string }) => { record(meta); return defaultReader.query(); } };
    const run = await runScript(scriptedCase, makeDeps({
      browser, client, reader,
      audit: async <T,>(type: string, _input: unknown, work: () => Promise<T>) => { auditTypes.push(type); return work(); },
    }), { repairEpisodes: 2 });
    expect(run.stepErrors).toEqual([]);
    expect(run.engine.get('E1')).toMatchObject({ assertionId: 'A1', verdict: 'PASS' });
    expect(run.engine.get('E2')).toMatchObject({ assertionId: 'A2', verdict: 'PASS' });
    expect(run.engine.get('E3')).toMatchObject({ assertionId: 'A3', verdict: 'PASS' });
    // 断言观测采集的证据进入求值记录
    expect(run.engine.get('E1')?.evidenceIds).toContain('ev-element');
    expect(run.engine.get('E2')?.evidenceIds).toContain('ev-http');
    // 动作步骤与每条断言的观测都按 step.<index>.<kind>[.assertId] 复用 audit
    expect(auditTypes).toEqual([
      'step.0.navigate', 'step.1.apiRequest', 'step.2.dbQuery',
      'step.3.assert.A1', 'step.3.assert.A2', 'step.3.assert.A3',
    ]);
    // 每个动作/断言观测拿到独立的 meta（不留共享或孤立的 actionId）
    expect(seenMetas.length).toBe(4);
    expect(new Set(seenMetas).size).toBe(seenMetas.length);
  });

  it('apiRequest 观测从响应证据读取 JSON', async () => {
    const readIds: string[] = [];
    const store = {
      readHttpResponse: async (id: string) => {
        readIds.push(id);
        // 非响应证据记录抛 HttpResponseUnavailableError，解释器应逐个尝试下一个 evidenceId
        if (id !== 'ev-response') throw new HttpResponseUnavailableError();
        return { status: 200, body: { ok: true } };
      },
    };
    const client = { request: async () => ({ summary: { status: 200, url: 'https://app.test/api/orders' }, evidenceIds: ['ev-decoy', 'ev-response'] }) };
    const run = await runScript(jsonCase, makeDeps({ store, client }), { repairEpisodes: 2 });
    expect(readIds).toEqual(['ev-decoy', 'ev-response']);
    expect(run.engine.get('E1')?.verdict).toBe('PASS');
    expect(run.engine.get('E2')?.verdict).toBe('FAIL');
  });

  it('不可修复的步骤失败记 stepErrors 且后续 assert 断言为 UNRESOLVED', async () => {
    // 导航失败且修复放弃；API/DB 观测点未建立（前序步骤失败）→ UNRESOLVED；
    // 元素观测被实际尝试但失败 → 按观测失败判 ERROR（观测动作失败 ≠ 未执行）。
    const totalFailureCase: ScriptedTestCase = {
      mode: 'scripted', id: 'M01-TC-003', covers: ['M01-AC-001'], actor: 'buyer', fixtures: [],
      steps: [
        { kind: 'navigate', url: '/cart' },
        { kind: 'apiRequest', operation: 'create-order', as: 'order' },
        { kind: 'dbQuery', sql: 'SELECT count(*)::int AS n FROM orders', as: 'orders' },
        { kind: 'assert', assertionIds: ['A1', 'A2', 'A3'] },
      ],
      expectations: scriptedCase.expectations,
    };
    const browser = {
      perform: async () => { throw new BrowserOperationError('browser', '导航失败', []); },
      observeElement: async () => { throw new BrowserOperationError('browser', '元素观测失败', []); },
      observeUrl: async () => { throw new BrowserOperationError('browser', '地址观测失败', []); },
    };
    const client = { request: async () => { throw new HttpOperationError('网络请求失败', 'network', []); } };
    const reader = { query: async () => { throw new DbOperationError('database', '数据库查询失败', []); } };
    const repairSteps: number[] = [];
    const run = await runScript(totalFailureCase, makeDeps({
      browser, client, reader,
      repair: async (ctx: { stepIndex: number }) => { repairSteps.push(ctx.stepIndex); return false; },
    }), { repairEpisodes: 1 });
    expect(repairSteps).toEqual([0]); // 仅 browser 类步骤失败触发修复回合，且只针对导航
    expect(run.stepErrors).toEqual([
      { step: 0, kind: 'browser', message: '导航失败' },
      { step: 1, kind: 'network', message: '网络请求失败' },
      { step: 2, kind: 'database', message: '数据库查询失败' },
    ]);
    expect(run.engine.get('E1')?.verdict).toBe('ERROR');
    expect(run.engine.get('E2')?.verdict).toBe('UNRESOLVED');
    expect(run.engine.get('E3')?.verdict).toBe('UNRESOLVED');
  });

  it('可修复步骤：repair 返回 true 后重试该步一次并成功', async () => {
    let navigateCalls = 0;
    const repairCtx: { stepIndex: number; error: string }[] = [];
    const browser = {
      ...defaultBrowser,
      perform: async (action: { kind: string }) => {
        if (action.kind === 'navigate') {
          navigateCalls++;
          if (navigateCalls === 1) throw new BrowserOperationError('browser', '首次导航失败', []);
        }
        return { evidenceIds: ['ev-action'], summary: { kind: action.kind } };
      },
    };
    const run = await runScript(scriptedCase, makeDeps({
      browser,
      repair: async (ctx: { stepIndex: number; error: string }) => { repairCtx.push({ stepIndex: ctx.stepIndex, error: ctx.error }); return true; },
    }), { repairEpisodes: 2 });
    expect(navigateCalls).toBe(2); // 首次失败 + 恢复后重试一次
    expect(repairCtx).toEqual([{ stepIndex: 0, error: '首次导航失败' }]);
    expect(run.stepErrors).toEqual([]);
    expect(run.engine.get('E1')?.verdict).toBe('PASS');
    expect(run.engine.get('E2')?.verdict).toBe('PASS');
  });

  it('修复回合达到上限后步骤失败记 stepErrors', async () => {
    const browser = {
      ...defaultBrowser,
      perform: async () => { throw new BrowserOperationError('browser', '导航失败', []); },
    };
    let repairCalls = 0;
    const run = await runScript(scriptedCase, makeDeps({
      browser,
      repair: async () => { repairCalls++; return false; },
    }), { repairEpisodes: 2 });
    expect(repairCalls).toBe(2); // 恰好用满 repairEpisodes 个回合
    expect(run.stepErrors).toEqual([{ step: 0, kind: 'browser', message: '导航失败' }]);
    // best-effort 继续：后续 API/DB 步骤照常执行并求值
    expect(run.engine.get('E2')?.verdict).toBe('PASS');
    expect(run.engine.get('E3')?.verdict).toBe('PASS');
  });

  it('HTTP 404 不是失败而是观察值', async () => {
    const notFoundCase: ScriptedTestCase = {
      mode: 'scripted', id: 'M01-TC-004', covers: ['M01-AC-001'], actor: 'buyer', fixtures: [],
      steps: [
        { kind: 'apiRequest', operation: 'create-order', as: 'order' },
        { kind: 'assert', assertionIds: ['A1'] },
      ],
      expectations: [
        { id: 'E1', text: '下单返回 404', assert: { id: 'A1', target: { kind: 'http', request: 'order' }, operator: 'status_equals', expected: 404 } },
      ],
    };
    const client = { request: async () => ({ summary: { status: 404, url: 'https://app.test/api/orders' }, evidenceIds: ['ev-404'] }) };
    const store = { readHttpResponse: async () => ({ status: 404, body: { error: 'not found' } }) };
    let repairCalls = 0;
    const run = await runScript(notFoundCase, makeDeps({
      client, store,
      repair: async () => { repairCalls++; return true; },
    }), { repairEpisodes: 2 });
    expect(repairCalls).toBe(0); // HTTP 状态码是观察值，不触发修复
    expect(run.stepErrors).toEqual([]);
    expect(run.engine.get('E1')).toMatchObject({ assertionId: 'A1', verdict: 'PASS' });
  });

  it('assert 步未执行（前面步骤失败）时对应断言 UNRESOLVED', async () => {
    // apiRequest 步失败（HTTP 网络错误不可修复）→ 请求观测点未建立 → E2 UNRESOLVED；
    // 与浏览器状态无关的元素断言仍在后续 assert 步求值（best-effort 继续的证据价值）。
    const partialCase: ScriptedTestCase = {
      mode: 'scripted', id: 'M01-TC-005', covers: ['M01-AC-001'], actor: 'buyer', fixtures: [],
      steps: [
        { kind: 'apiRequest', operation: 'create-order', as: 'order' },
        { kind: 'assert', assertionIds: ['A1', 'A2'] },
      ],
      expectations: [
        { id: 'E1', text: '角标为 2', assert: { id: 'A1', target: { kind: 'element', locator: { strategy: 'css', value: '.badge' } }, operator: 'text_equals', expected: '2' } },
        { id: 'E2', text: '下单返回 200', assert: { id: 'A2', target: { kind: 'http', request: 'order' }, operator: 'status_equals', expected: 200 } },
      ],
    };
    const client = { request: async () => { throw new HttpOperationError('网络请求失败', 'network', []); } };
    const run = await runScript(partialCase, makeDeps({ client }), { repairEpisodes: 2 });
    expect(run.stepErrors).toEqual([{ step: 0, kind: 'network', message: '网络请求失败' }]);
    expect(run.engine.get('E2')?.verdict).toBe('UNRESOLVED');
    expect(run.engine.get('E1')?.verdict).toBe('PASS');
  });

  it('观测动作失败时该断言 ERROR 且不触发修复', async () => {
    const assertOnlyCase: ScriptedTestCase = {
      mode: 'scripted', id: 'M01-TC-006', covers: ['M01-AC-001'], actor: 'buyer', fixtures: [],
      steps: [{ kind: 'assert', assertionIds: ['A1'] }],
      expectations: [
        { id: 'E1', text: '角标为 2', assert: { id: 'A1', target: { kind: 'element', locator: { strategy: 'css', value: '.badge' } }, operator: 'text_equals', expected: '2' } },
      ],
    };
    const browser = {
      ...defaultBrowser,
      observeElement: async () => { throw new BrowserOperationError('browser', '元素观测失败', []); },
    };
    let repairCalls = 0;
    const run = await runScript(assertOnlyCase, makeDeps({
      browser,
      repair: async () => { repairCalls++; return true; },
    }), { repairEpisodes: 2 });
    expect(repairCalls).toBe(0); // assert 步内的观测失败不是步骤失败，不进入修复回合
    expect(run.stepErrors).toEqual([]);
    expect(run.engine.get('E1')?.verdict).toBe('ERROR');
    expect(run.engine.get('E1')?.detail).toBe('元素观测失败');
  });

  it('读回响应时宿主级存储错误作为步骤失败上抛而非静默吞掉', async () => {
    const store = { readHttpResponse: async () => { throw new Error('宿主存储异常'); } };
    const run = await runScript(jsonCase, makeDeps({ store }), { repairEpisodes: 2 });
    // 裸 catch 会把宿主异常吞成 body=null；除 HttpResponseUnavailableError 外应记步骤失败
    expect(run.stepErrors).toEqual([{ step: 0, kind: 'step', message: '宿主存储异常' }]);
    expect(run.engine.get('E1')?.verdict).toBe('UNRESOLVED'); // 响应体不可得，json 断言无从取值
  });

  it('repair 回调被取消时中断路径上抛', async () => {
    const browser = {
      ...defaultBrowser,
      perform: async () => { throw new BrowserOperationError('browser', '导航失败', []); },
    };
    await expect(runScript(scriptedCase, makeDeps({
      browser,
      repair: async () => { throw new BrowserOperationError('cancelled', '修复回合已取消', []); },
    }), { repairEpisodes: 2 })).rejects.toThrow('修复回合已取消');
  });

  it('观测被取消时中断路径重新抛出', async () => {
    const assertOnlyCase: ScriptedTestCase = {
      mode: 'scripted', id: 'M01-TC-007', covers: ['M01-AC-001'], actor: 'buyer', fixtures: [],
      steps: [{ kind: 'assert', assertionIds: ['A1'] }],
      expectations: [
        { id: 'E1', text: '角标为 2', assert: { id: 'A1', target: { kind: 'element', locator: { strategy: 'css', value: '.badge' } }, operator: 'text_equals', expected: '2' } },
      ],
    };
    const browser = {
      ...defaultBrowser,
      observeElement: async () => { throw new BrowserOperationError('cancelled', '浏览器操作已取消', []); },
    };
    await expect(runScript(assertOnlyCase, makeDeps({ browser }), { repairEpisodes: 2 })).rejects.toThrow('浏览器操作已取消');
  });
});
