import { expect, it } from 'vitest';
import { APICallError } from 'ai';
import { compactContext, buildCompactionPrompt, COMPACTION_THRESHOLD, KEEP_RECENT_PAIRS, needsCompaction } from '../src/chat-compaction';
import { wrapSnapshot, type ContextTurn } from '../src/chat-context';

const turn = (index: number): ContextTurn[] => [
  { role: 'user', content: wrapSnapshot(`问题${index}`, `{"i":${index}}`), begin: index * 2 + 1 },
  { role: 'assistant', content: `回答${index}`, begin: index * 2 + 1 },
];
const turns = (count: number): ContextTurn[] => Array.from({ length: count }, (_, i) => turn(i)).flat();

it('触发判定为估算达到窗口 80%（含边界）', () => {
  // 0.8*100 与 80 在浮点下精确相等，用严格低于阈值的值验证不触发。
  expect(needsCompaction(79.9, 100)).toBe(false);
  expect(needsCompaction(COMPACTION_THRESHOLD * 100, 100)).toBe(true);
  expect(needsCompaction(100, 100)).toBe(true);
});

it('压缩保留最近 4 对完整轮次，覆盖边界为最后一对被覆盖轮次的 begin', async () => {
  const called: string[] = [];
  const result = await compactContext({
    turns: turns(KEEP_RECENT_PAIRS + 2), window: 1_000_000,
    summarize: async prompt => { called.push(prompt); return '新摘要'; },
    signal: new AbortController().signal,
  });
  expect(result.summary).toBe('新摘要');
  // 共 6 对，覆盖第 0、1 两对（末对 begin=3），第 2 对开始保留。
  expect(result.coversTo).toBe(3);
  expect(called).toHaveLength(1);
  expect(called[0]).toContain('问题0');
  expect(called[0]).toContain('无'); // 前次摘要占位
  expect(called[0]).not.toContain(`问题${KEEP_RECENT_PAIRS + 1}`); // 近期轮次不进入压缩请求
});

it('带前次摘要时滚动合成', async () => {
  const called: string[] = [];
  await compactContext({
    summary: '旧摘要', turns: turns(KEEP_RECENT_PAIRS + 1), window: 1_000_000,
    summarize: async prompt => { called.push(prompt); return '合并摘要'; },
    signal: new AbortController().signal,
  });
  expect(called[0]).toContain('旧摘要');
});

it('历史过长时分段压缩并滚动前传', async () => {
  const called: string[] = [];
  // 每对约几百 token，窗口压小 → 单段塞不下全部分段，分成多段
  const longTurns = turns(10).map(t => ({ ...t, content: `${t.content}${'长'.repeat(2000)}` }));
  const result = await compactContext({
    turns: longTurns, window: 8_000,
    summarize: async prompt => { called.push(prompt); return `段摘要${called.length}`; },
    signal: new AbortController().signal,
  });
  expect(called.length).toBeGreaterThan(1);
  expect(called[1]).toContain('段摘要1'); // 前段摘要滚动前传
  expect(result.summary).toBe(`段摘要${called.length}`);
  // 覆盖前 6 对（末对 begin=11），第 6 对开始保留。
  expect(result.coversTo).toBe(11);
});

it('近期轮次已占满时无法压缩，明确报错不静默截断', async () => {
  const error = await compactContext({
    turns: turns(KEEP_RECENT_PAIRS), window: 1_000_000,
    summarize: async () => '不应调用', signal: new AbortController().signal,
  }).catch((value: unknown) => value);
  // 确定性失败按不可重试的 APICallError 抛出，避免备用模型与退避重试白付时间。
  expect(APICallError.isInstance(error)).toBe(true);
  expect((error as APICallError).isRetryable).toBe(false);
  expect((error as Error).message).toContain('无法通过压缩腾出空间');
});

it('取消信号中断压缩', async () => {
  const controller = new AbortController();
  controller.abort();
  await expect(compactContext({
    turns: turns(KEEP_RECENT_PAIRS + 1), window: 1_000_000,
    summarize: async () => '不应调用', signal: controller.signal,
  })).rejects.toThrow();
});

it('压缩提示词要求保留目标决策与未解决事项，旧快照数字不当作当前状态', () => {
  const prompt = buildCompactionPrompt('前次内容', [{ role: 'user', content: '历史消息', begin: 1 }]);
  expect(prompt).toContain('前次内容');
  expect(prompt).toContain('用户：历史消息');
  expect(prompt).toContain('用户目标');
  expect(prompt).toContain('快照');
});
