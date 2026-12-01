import { cleanup, render } from 'ink-testing-library';
import { afterEach, expect, it, vi } from 'vitest';
import { SessionApp, type RunSessionOptions } from '../src/session';
import { deferred, KEYS, waitFor } from './helpers';

afterEach(() => { cleanup(); });

const frame = (ui: ReturnType<typeof render>) => ui.lastFrame() ?? '';
const mounted = () => new Promise<void>((resolve) => setTimeout(resolve, 50));
const noUsage = { resetSession: () => {}, loadSessionUsage: async () => '' };
const options = (overrides: Partial<RunSessionOptions> = {}): RunSessionOptions => ({
  ...noUsage, tokenize: (text: string) => [text],
  runSlashCommand: async () => ({ kind: 'log' as const, code: 0, lines: ['命令完成'] }),
  resolveReview: async () => { throw new Error('unused'); },
  chatReply: async (text: string) => `回答：${text}`,
  ...overrides,
});
// 从对话内容末尾向前找输入行（前缀为“> ”）。
const inputLine = (ui: ReturnType<typeof render>) => [...frame(ui).split('\n')].reverse().find((line) => line.trim() === '>' || line.trim().startsWith('> ')) ?? '';
const send = (ui: ReturnType<typeof render>, text: string) => { ui.stdin.write(text); ui.stdin.write(KEYS.enter); };
// 等到文本出现且本轮操作收尾，避免下一次输入落在执行中被丢弃。
const done = (ui: ReturnType<typeof render>, text: string) => waitFor(() => frame(ui).includes(text) && !frame(ui).includes('Ctrl+C 中断'));

it('↑/↓ 在已提交输入间切换，越过最新项后恢复草稿', async () => {
  const ui = render(<SessionApp options={options()} />);
  await mounted();
  send(ui, '第一条'); await done(ui, '回答：第一条');
  send(ui, '第二条'); await done(ui, '回答：第二条');
  ui.stdin.write('草稿');
  await waitFor(() => frame(ui).includes('> 草稿'));
  ui.stdin.write(KEYS.up);
  await waitFor(() => frame(ui).includes('> 第二条'));
  ui.stdin.write(KEYS.up);
  await waitFor(() => frame(ui).includes('> 第一条'));
  // 已到最旧，继续 ↑ 保持不动。
  ui.stdin.write(KEYS.up);
  await new Promise<void>((resolve) => setTimeout(resolve, 50));
  expect(frame(ui)).toContain('> 第一条');
  // ↓ 回到较新项，再 ↓ 恢复草稿。
  ui.stdin.write(KEYS.down);
  await waitFor(() => frame(ui).includes('> 第二条'));
  ui.stdin.write(KEYS.down);
  await waitFor(() => frame(ui).includes('> 草稿'));
});

it('历史包含斜杠命令，连续重复输入只记一次', async () => {
  const ui = render(<SessionApp options={options()} />);
  await mounted();
  const replies = () => (frame(ui).match(/回答：甲/g) ?? []).length;
  send(ui, '甲'); await waitFor(() => replies() === 1 && !frame(ui).includes('Ctrl+C 中断'));
  send(ui, '甲'); await waitFor(() => replies() === 2 && !frame(ui).includes('Ctrl+C 中断'));
  send(ui, '/status'); await done(ui, '命令完成');
  send(ui, '乙'); await done(ui, '回答：乙');
  // 历史应为：甲、/status、乙。
  ui.stdin.write(KEYS.up);
  await waitFor(() => frame(ui).includes('> 乙'));
  ui.stdin.write(KEYS.up);
  await waitFor(() => frame(ui).includes('> /status'));
  ui.stdin.write(KEYS.up);
  await waitFor(() => frame(ui).includes('> 甲'));
});

it('输入以 / 开头显示候选时 ↑/↓ 仍切换候选而非历史', async () => {
  const slashCommands = [{ name: 'reqs', description: '条款' }, { name: 'review', description: '审核' }];
  const ui = render(<SessionApp options={options({ slashCommands })} />);
  await mounted();
  send(ui, '旧输入'); await done(ui, '回答：旧输入');
  ui.stdin.write('/r');
  await waitFor(() => frame(ui).includes('/reqs 条款'));
  ui.stdin.write(KEYS.down);
  ui.stdin.write(KEYS.tab);
  await waitFor(() => frame(ui).includes('> /review'));
  expect(frame(ui)).not.toContain('> 旧输入');
});

it('/clear 后清空输入历史', async () => {
  const runSlashCommand = vi.fn(async (tokens: string[]) => tokens[0] === 'clear'
    ? { kind: 'clear' as const }
    : { kind: 'log' as const, code: 0, lines: ['命令完成'] });
  const ui = render(<SessionApp options={options({ runSlashCommand })} />);
  await mounted();
  send(ui, '旧输入'); await done(ui, '回答：旧输入');
  send(ui, '/clear'); await done(ui, '已清空对话历史');
  ui.stdin.write(KEYS.up);
  await new Promise<void>((resolve) => setTimeout(resolve, 50));
  expect(inputLine(ui).trim()).toBe('>');
  expect(frame(ui)).not.toContain('> 旧输入');
});

it('执行中 ↑ 仍可切换历史输入', async () => {
  const release = deferred<void>();
  const chatReply = vi.fn(async () => { await release.promise; return '主回答'; });
  const ui = render(<SessionApp options={options({ chatReply })} />);
  await mounted();
  send(ui, '主问题');
  await waitFor(() => /执行中 \d+s/.test(frame(ui)));
  ui.stdin.write(KEYS.up);
  await waitFor(() => frame(ui).includes('> 主问题'));
  release.resolve();
  await waitFor(() => frame(ui).includes('主回答'));
});

it('执行中提示显示在对话区域末尾，输入框保持输入行', async () => {
  const release = deferred<void>();
  const chatReply = vi.fn(async () => { await release.promise; return '主回答'; });
  const ui = render(<SessionApp options={options({ chatReply })} />);
  await mounted();
  send(ui, '主问题');
  await waitFor(() => /执行中 \d+s/.test(frame(ui)));
  const lines = frame(ui).split('\n');
  const busy = lines.findIndex((line) => /执行中 \d+s/.test(line));
  const input = lines.findIndex((line) => line.trim() === '>');
  expect(busy).toBeGreaterThan(-1);
  expect(input).toBeGreaterThan(busy);
  // 输入框不再承载执行中提示。
  expect(inputLine(ui)).not.toMatch(/执行中/);
  release.resolve();
  await waitFor(() => frame(ui).includes('主回答'));
});
