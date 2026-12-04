import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import { BrowserHost } from '../src/browser/actions';
import type { BrowserSession } from '../src/browser/session';
import * as capture from '../src/browser/capture';
import { createEvidenceRedactor } from '../src/evidence/redactor';
import type { EvidenceStore } from '../src/evidence/store';

const meta = { actionId: 'a-1', phase: 'execution' as const };
const signal = () => new AbortController().signal;

/** 构造最小假 BrowserSession：page.locator 返回带观测方法的假定位器，evaluate/screenshot 直接抛错走证据失败路径。 */
function fakeSession(options: { count: number; text?: string; visible?: boolean; url: string; failCount?: boolean; failText?: boolean }): BrowserSession {
  const locator = {
    count: async () => { if (options.failCount) throw new Error('元素查询失败'); return options.count; },
    isVisible: async () => options.visible ?? false,
    innerText: async () => { if (options.failText) throw new Error('文本读取失败'); return options.text ?? ''; },
    waitFor: async () => {},
    first: () => locator,
  };
  const context = Object.assign(new EventEmitter(), {
    setDefaultTimeout() {},
    setDefaultNavigationTimeout() {},
    cookies: async () => [] as { value: string }[],
  });
  const page = {
    locator: () => locator,
    url: () => options.url,
    isClosed: () => false,
    // 采证依赖 page.evaluate + page.screenshot；假对象抛错使 observeElement 走采证失败路径。
    evaluate: async () => { throw new Error('假页面不支持采证'); },
    screenshot: async () => { throw new Error('假页面不支持截图'); },
    goto: async () => {},
  };
  return { browser: {}, context, page, close: async () => {} } as unknown as BrowserSession;
}

function makeHost(session: BrowserSession) {
  const store = {
    saveDom: vi.fn(async () => ({ id: 'dom' })),
    saveScreenshot: vi.fn(async () => ({ id: 'png' })),
  };
  const host = new BrowserHost({
    baseURL: 'http://localhost/',
    evidence: store as unknown as EvidenceStore,
    redactor: createEvidenceRedactor(),
    launch: async () => session,
  });
  return { host, store };
}

describe('BrowserHost scripted 断言观测', () => {
  it('observeElement 返回元素存在/可见/文本观察值', async () => {
    const { host } = makeHost(fakeSession({ count: 1, visible: true, text: '购物车 2 件', url: 'http://x/cart' }));
    // 采证成功路径：capturePage 正常返回，证据 ID 进 evidenceIds。
    const spy = vi.spyOn(capture, 'capturePage').mockResolvedValue({ dom: [], screenshot: { kind: 'masked-capture' } });
    try {
      const result = await host.observeElement({ strategy: 'css', value: '#cart-count' }, meta, signal());
      expect(result.observation).toEqual({ kind: 'element', exists: true, visible: true, text: '购物车 2 件' });
      expect(result.evidenceIds).toEqual(['dom', 'png']);
    } finally { spy.mockRestore(); await host.close(); }
  });
  it('observeElement 元素不存在时 exists=false 且 text=null', async () => {
    const { host } = makeHost(fakeSession({ count: 0, url: 'http://x/cart' }));
    const spy = vi.spyOn(capture, 'capturePage').mockResolvedValue({ dom: [], screenshot: { kind: 'masked-capture' } });
    try {
      const result = await host.observeElement({ strategy: 'css', value: '#missing' }, meta, signal());
      expect(result.observation).toEqual({ kind: 'element', exists: false, visible: false, text: null });
    } finally { spy.mockRestore(); await host.close(); }
  });
  it('observeUrl 返回当前页面地址', async () => {
    const { host } = makeHost(fakeSession({ count: 0, url: 'http://x/cart' }));
    try {
      const result = await host.observeUrl(meta, signal());
      expect(result.observation).toEqual({ kind: 'url', url: 'http://x/cart' });
      expect(result.evidenceIds).toEqual([]);
    } finally { await host.close(); }
  });
  it('observeElement innerText 读取失败时 text=null（衔接文本算子 UNRESOLVED）', async () => {
    const { host } = makeHost(fakeSession({ count: 1, visible: true, failText: true, url: 'http://x/cart' }));
    const spy = vi.spyOn(capture, 'capturePage').mockResolvedValue({ dom: [], screenshot: { kind: 'masked-capture' } });
    try {
      const result = await host.observeElement({ strategy: 'css', value: '#cart-count' }, meta, signal());
      expect(result.observation).toEqual({ kind: 'element', exists: true, visible: true, text: null });
    } finally { spy.mockRestore(); await host.close(); }
  });
  it('observeElement 观测中途取消时抛 cancelled，不把取消误报成确定性观察值', async () => {
    const controller = new AbortController();
    const { host } = makeHost(fakeSession({ count: 1, visible: true, text: '购物车 2 件', url: 'http://x/cart' }));
    // 采证中途触发 abort：观察值已取得，但取消优先，已收集的证据 ID 随错误保留。
    const spy = vi.spyOn(capture, 'capturePage').mockImplementation(async () => { controller.abort(); return { dom: [], screenshot: { kind: 'masked-capture' } }; });
    try {
      await expect(host.observeElement({ strategy: 'css', value: '#cart-count' }, meta, controller.signal)).rejects.toMatchObject({ kind: 'cancelled', evidenceIds: ['dom', 'png'] });
    } finally { spy.mockRestore(); await host.close(); }
  });
  it('observeElement count 查询失败时向上抛出，不折叠成 exists=false', async () => {
    const { host } = makeHost(fakeSession({ count: 1, failCount: true, url: 'http://x/cart' }));
    try {
      // 查询失败必须以观测失败上抛（由上层转成观测失败），而不是给出确定性的 exists=false。
      await expect(host.observeElement({ strategy: 'css', value: '#cart-count' }, meta, signal())).rejects.toThrow('元素查询失败');
    } finally { await host.close(); }
  });
  it('observeElement 采证失败不影响观察值返回', async () => {
    const { host } = makeHost(fakeSession({ count: 1, visible: true, text: '购物车 2 件', url: 'http://x/cart' }));
    // capturePage 抛错时仍返回 observation，evidenceIds 为空——观测值优先于证据完整性。
    const spy = vi.spyOn(capture, 'capturePage').mockRejectedValue(new Error('页面切换'));
    try {
      const result = await host.observeElement({ strategy: 'css', value: '#cart-count' }, meta, signal());
      expect(result.observation).toEqual({ kind: 'element', exists: true, visible: true, text: '购物车 2 件' });
      expect(result.evidenceIds).toEqual([]);
    } finally { spy.mockRestore(); await host.close(); }
  });
});
