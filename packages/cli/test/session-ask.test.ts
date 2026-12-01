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

type FailureFn = (info: { title: string; reason: string; detail: string; allowSkip: boolean }) => Promise<'retry' | 'skip' | 'abort'>;
// 注入给命令的 failurePrompt：调用方可显式请求 allowSkip，未提供时由 dispatcher 按命令补充。
type InjectedFailureFn = (info: { title: string; reason: string; detail: string; allowSkip?: boolean }) => Promise<'retry' | 'skip' | 'abort'>;

function lastInjectedFailure(): InjectedFailureFn | undefined {
  const options = cliMainSpy.mock.calls.at(-1)?.[1] as { dependencies?: { failurePrompt?: InjectedFailureFn } } | undefined;
  return options?.dependencies?.failurePrompt;
}

describe('dispatcher 的 failurePrompt 接线', () => {
  it('init/profile/reqs/plan 注入 failurePrompt，run 不注入', async () => {
    const failureSlot: { current: FailureFn | undefined } = { current: async () => 'retry' };
    for (const [token, expected] of [['init', true], ['profile', true], ['reqs', true], ['plan', true], ['run', false]] as const) {
      cliMainSpy.mockClear();
      const dispatch = createDispatcher({}, undefined, undefined, undefined, undefined, failureSlot);
      await dispatch([token], signal());
      expect(cliMainSpy).toHaveBeenCalledOnce();
      if (expected) expect(typeof lastInjectedFailure()).toBe('function');
      else expect(lastInjectedFailure()).toBeUndefined();
    }
  });

  it('调用注入的 failurePrompt 转发到 failureSlot 并携带 allowSkip', async () => {
    const handler = vi.fn(async (): Promise<'retry'> => 'retry');
    const failureSlot: { current: FailureFn | undefined } = { current: handler };
    const dispatch = createDispatcher({}, undefined, undefined, undefined, undefined, failureSlot);
    await dispatch(['profile'], signal());
    const failure = lastInjectedFailure();
    expect(failure).toBeDefined();
    await expect(failure!({ title: '画像合成（auth.yaml）', reason: 'model-error', detail: '上游过载' })).resolves.toBe('retry');
    expect(handler).toHaveBeenCalledExactlyOnceWith({ title: '画像合成（auth.yaml）', reason: 'model-error', detail: '上游过载', allowSkip: true });
    // reqs 是单任务，无跳过语义
    await dispatch(['reqs'], signal());
    await expect(lastInjectedFailure()!({ title: '条款提炼（模块 M）', reason: 'budget', detail: '步数预算耗尽' })).resolves.toBe('retry');
    expect(handler).toHaveBeenLastCalledWith({ title: '条款提炼（模块 M）', reason: 'budget', detail: '步数预算耗尽', allowSkip: false });
  });

  it('命令显式请求 allowSkip 时转发 true（plan 全部模块）', async () => {
    const handler = vi.fn(async (): Promise<'skip'> => 'skip');
    const failureSlot: { current: FailureFn | undefined } = { current: handler };
    const dispatch = createDispatcher({}, undefined, undefined, undefined, undefined, failureSlot);
    await dispatch(['plan'], signal());
    const failure = lastInjectedFailure();
    await expect(failure!({ title: '用例规划（模块 M）', reason: 'model-error', detail: '上游过载', allowSkip: true })).resolves.toBe('skip');
    expect(handler).toHaveBeenCalledExactlyOnceWith({ title: '用例规划（模块 M）', reason: 'model-error', detail: '上游过载', allowSkip: true });
  });

  it('failureSlot 未登记时不注入 failurePrompt，命令按既往行为失败退出', async () => {
    const failureSlot: { current: FailureFn | undefined } = { current: undefined };
    const dispatch = createDispatcher({}, undefined, undefined, undefined, undefined, failureSlot);
    await dispatch(['init'], signal());
    expect(lastInjectedFailure()).toBeUndefined();
  });

  it('createSlashDispatcher 无会话路径下不注入 failurePrompt', async () => {
    const dispatch = createSlashDispatcher({}, undefined);
    await dispatch(['init'], signal());
    expect(lastInjectedFailure()).toBeUndefined();
  });
});
