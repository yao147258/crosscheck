import { expect, it } from 'vitest';
import { hasProgressListener, reportProgress, reportToolCall, summarizeInput, withProgress, type ProgressListener, type ToolCallDisplay } from '../src/progress';

it('进度只送达当前异步上下文的监听器，监听器异常不外抛', async () => {
  const a: string[] = [], b: string[] = [];
  await Promise.all([
    withProgress((line) => a.push(line), async () => { await Promise.resolve(); reportProgress('甲'); }),
    withProgress((line) => b.push(line), async () => { reportProgress('乙'); }),
  ]);
  reportProgress('无监听器');
  expect(a).toEqual(['甲']);
  expect(b).toEqual(['乙']);
  expect(() => withProgress(() => { throw new Error('坏监听器'); }, () => reportProgress('丙'))).not.toThrow();
});

it('概括工具输入时跳过敏感字段与非标量字段并截断', () => {
  expect(summarizeInput({ method: 'GET', path: '/api/items', password: 'p', headers: { a: 1 }, body: 'token=abc' })).toBe('method=GET, path=/api/items');
  expect(summarizeInput({ url: 'x'.repeat(60) })).toBe(`url=${'x'.repeat(40)}…`);
  expect(summarizeInput('文本')).toBe('');
});

it('仅在登记了进度监听器的异步上下文内报告存在监听器', async () => {
  expect(hasProgressListener()).toBe(false);
  await withProgress(() => {}, async () => { expect(hasProgressListener()).toBe(true); });
});

it('工具调用事件送达当前监听器的 toolCall 方法，缺失、异常或无监听器时静默', async () => {
  const events: ToolCallDisplay[] = [], plain: string[] = [];
  const rich = ((line: string) => plain.push(line)) as ProgressListener;
  rich.toolCall = (e) => events.push(e);
  await Promise.all([
    withProgress(rich, async () => { await Promise.resolve(); reportToolCall({ phase: 'start', name: 'http_request', category: 'http', summary: 'method=GET', ok: false }); }),
    withProgress((line) => plain.push(line), () => { reportToolCall({ phase: 'start', name: 'other', category: 'profile', summary: '', ok: false }); }),
  ]);
  reportToolCall({ phase: 'end', name: 'other', category: 'profile', summary: '', ok: true });
  expect(events).toEqual([{ phase: 'start', name: 'http_request', category: 'http', summary: 'method=GET', ok: false }]);
  const bad = (() => {}) as ProgressListener;
  bad.toolCall = () => { throw new Error('坏监听器'); };
  expect(() => withProgress(bad, () => reportToolCall({ phase: 'start', name: 'x', category: 'project', summary: '', ok: false }))).not.toThrow();
});

