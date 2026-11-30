import { expect, it, vi, describe } from 'vitest';
import type { UserEnvironmentInput } from '@crosscheck/core';

// 拦截 cliMain，只捕获 dispatcher 传入的 options（dependencies），不执行真实命令。
const { cliMainSpy } = vi.hoisted(() => ({ cliMainSpy: vi.fn(async (_argv?: string[], _options?: unknown) => 0) }));

vi.mock('../src/main', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/main')>();
  return { ...actual, cliMain: (argv: string[], options?: unknown) => cliMainSpy(argv, options) };
});

// vi.mock 会提升到文件顶部，这里用顶层 await 保证先注册 mock 再加载被测模块
const { createDispatcher, createSlashDispatcher } = await import('../src/session');

type AskFn = (request: { candidates: string[] }) => Promise<UserEnvironmentInput[] | undefined>;

// 取最近一次 cliMain 调用被注入的 init.ask
function lastInjectedAsk(): AskFn | undefined {
  const options = cliMainSpy.mock.calls.at(-1)?.[1] as { dependencies?: { init?: { ask?: AskFn } } } | undefined;
  return options?.dependencies?.init?.ask;
}

const signal = () => new AbortController().signal;

describe('dispatcher 的 init.ask 接线', () => {
  it('init 与 profile 命令都向 cliMain 注入 init.ask 函数', async () => {
    for (const token of ['init', 'profile'] as const) {
      cliMainSpy.mockClear();
      const dispatch = createDispatcher({});
      await dispatch([token], signal());
      expect(cliMainSpy).toHaveBeenCalledOnce();
      expect(typeof lastInjectedAsk()).toBe('function');
    }
  });

  it('调用注入的 ask 会转发到已登记的 askSlot 处理器', async () => {
    const handler = vi.fn(async (): Promise<UserEnvironmentInput[]> => [{ name: 'localhost', baseURL: 'http://localhost:8080' }]);
    const askSlot: { current: ((request: { candidates: string[] }) => Promise<UserEnvironmentInput[] | undefined>) | undefined } = { current: handler };
    const dispatch = createDispatcher({}, undefined, undefined, undefined, askSlot);
    await dispatch(['init'], signal());
    const ask = lastInjectedAsk();
    expect(ask).toBeDefined();
    const request = { candidates: ['本地 8080'] };
    await expect(ask!({...request})).resolves.toEqual([{ name: 'localhost', baseURL: 'http://localhost:8080' }]);
    expect(handler).toHaveBeenCalledExactlyOnceWith(request);
  });

  it('askSlot.current 未登记时 ask 返回 undefined', async () => {
    const askSlot: { current: ((request: { candidates: string[] }) => Promise<UserEnvironmentInput[] | undefined>) | undefined } = { current: undefined };
    const dispatch = createDispatcher({}, undefined, undefined, undefined, askSlot);
    await dispatch(['init'], signal());
    await expect(lastInjectedAsk()!({ candidates: [] })).resolves.toBeUndefined();
  });

  it('createSlashDispatcher 无会话路径下 ask 恒为 undefined', async () => {
    const dispatch = createSlashDispatcher({}, undefined);
    await dispatch(['init'], signal());
    expect(typeof lastInjectedAsk()).toBe('function');
    await expect(lastInjectedAsk()!({ candidates: ['任意'] })).resolves.toBeUndefined();
  });
});
