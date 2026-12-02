import { cleanup, render } from 'ink-testing-library';
import { afterEach, expect, it, vi } from 'vitest';
import { readdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { projectUsageLocation } from '@crosscheck/models';
import { scriptedModel } from '../../agent/src/testing/scripted-model';
import { cleanupProjects, createProject } from './fixture';
import { sessionCommand } from '../../cli/src/session';
import { SessionStore } from '../../cli/src/session-store';
import * as tui from '../src/index';
import { SessionApp, type RegisterSessionSettle, type RunSessionOptions, type SessionProgress } from '../src/session';
import { deferred, KEYS, renderInteractive, terminalSnapshot, waitFor } from './helpers';

const exit = vi.hoisted(() => vi.fn());
vi.mock('ink', async (importOriginal) => {
  const ink = await importOriginal<typeof import('ink')>();
  return { ...ink, useApp: () => ({ ...ink.useApp(), exit }) };
});

afterEach(async () => { cleanup(); exit.mockReset(); await cleanupProjects(); });

const frame = (ui: ReturnType<typeof render>) => ui.lastFrame() ?? '';
const noUsage = { resetSession: () => {}, loadSessionUsage: async () => '' };
const mounted = () => new Promise<void>((resolve) => setTimeout(resolve, 50));
const options = (overrides: Partial<RunSessionOptions>): RunSessionOptions => ({
  ...noUsage, slashCommands: [], tokenize: (text: string) => [text],
  runSlashCommand: async () => ({ kind: 'exit' as const }), resolveReview: async () => { throw new Error('unused'); },
  chatReply: async () => '主回答', ...overrides,
});

it('空闲时 /btw 调用旁支回调并展示问答，不经过斜杠命令', async () => {
  const runSlashCommand = vi.fn(async () => ({ kind: 'exit' as const }));
  const btwReply = vi.fn(async (_text: string, _signal: AbortSignal) => '旁支回答');
  const ui = render(<SessionApp options={options({ runSlashCommand, btwReply })} />);
  await mounted();
  ui.stdin.write('/btw 旁支问题'); ui.stdin.write(KEYS.enter);
  await waitFor(() => frame(ui).includes('旁支回答'));
  expect(btwReply.mock.calls[0]?.[0]).toBe('旁支问题');
  expect(runSlashCommand).not.toHaveBeenCalled();
  // 旁支视图只回显问题本身，不再显示 /btw 前缀。
  expect(frame(ui)).toContain('旁支问题');
});

it('执行中可编辑输入框并输入 /btw 并发提问，主操作不中断且随后正常完成', async () => {
  const release = deferred<void>();
  const chatReply = vi.fn(async () => { await release.promise; return '主回答'; });
  const btwReply = vi.fn(async () => '旁支回答');
  const ui = render(<SessionApp options={options({ chatReply, btwReply })} />);
  await mounted();
  ui.stdin.write('主问题'); ui.stdin.write(KEYS.enter);
  await waitFor(() => frame(ui).includes('执行中'));
  ui.stdin.write('/btw 旁支问题');
  await waitFor(() => frame(ui).includes('> /btw 旁支问题'));
  ui.stdin.write(KEYS.enter);
  await waitFor(() => frame(ui).includes('旁支回答'));
  // 旁支视图只显示旁支内容，主任务状态以一行提示保留。
  expect(frame(ui)).toContain('执行中');
  expect(frame(ui)).toContain('后台更新等待中');
  expect(chatReply).toHaveBeenCalledTimes(1);
  release.resolve();
  await new Promise<void>((resolve) => setTimeout(resolve, 50));
  ui.stdin.write(KEYS.escape);
  await waitFor(() => frame(ui).includes('主回答'));
  expect(frame(ui)).toContain('主问题');
});

it('旁支视图只显示旁支问答，Esc 返回后恢复主对话', async () => {
  const btwReply = vi.fn(async () => '旁支回答');
  const ui = render(<SessionApp options={options({ btwReply })} />);
  await mounted();
  ui.stdin.write('主问题'); ui.stdin.write(KEYS.enter);
  await waitFor(() => frame(ui).includes('主回答'));
  ui.stdin.write('/btw 旁支问题'); ui.stdin.write(KEYS.enter);
  await waitFor(() => frame(ui).includes('旁支回答'));
  expect(frame(ui)).toContain('Esc 关闭');
  ui.stdin.write(KEYS.escape);
  await waitFor(() => frame(ui).includes('主回答') && !frame(ui).includes('Esc 关闭'));
  expect(frame(ui)).not.toContain('旁支回答');
  expect(frame(ui)).not.toContain('旁支问题');
});

it('旁支视图内输入普通文本自动作为追问', async () => {
  const btwReply = vi.fn(async (text: string) => `回答：${text}`);
  const ui = render(<SessionApp options={options({ btwReply })} />);
  await mounted();
  ui.stdin.write('/btw 第一问'); ui.stdin.write(KEYS.enter);
  await waitFor(() => frame(ui).includes('回答：第一问'));
  await waitFor(() => !frame(ui).includes('旁支提问进行中'));
  ui.stdin.write('第二问'); ui.stdin.write(KEYS.enter);
  await waitFor(() => frame(ui).includes('回答：第二问'));
  expect(btwReply.mock.calls.map((call) => call[0])).toEqual(['第一问', '第二问']);
});

it('旁支面板整屏覆盖主对话，Esc 关闭后不再显示旁支内容', async () => {
  const btwReply = vi.fn(async () => '旁支回答');
  const ui = renderInteractive(<SessionApp options={options({ btwReply })} />);
  try {
    await mounted();
    ui.stdin.write('主问题'); ui.stdin.write(KEYS.enter);
    await waitFor(() => terminalSnapshot(ui.writes()).lines.some(line => line.includes('主回答')));
    ui.stdin.write('/btw 旁支问题'); ui.stdin.write(KEYS.enter);
    await waitFor(() => terminalSnapshot(ui.writes()).lines.some(line => line.includes('旁支回答')));
    // 面板整屏覆盖主对话：面板体（标题行及以下）看不到主对话内容，但能看到等待提示。
    // 面板帧高为 rows-1（错开 ink win32 全屏重放阈值），面板独占屏幕，静态流不参与面板帧。
    let screen = terminalSnapshot(ui.writes());
    expect(screen.lines.slice(1).some(line => line.includes('主回答'))).toBe(false);
    expect(screen.lines.some(line => line.includes('后台更新等待中'))).toBe(true);
    ui.stdin.write(KEYS.escape);
    await waitFor(() => terminalSnapshot(ui.writes()).lines.some(line => line.includes('主回答')));
    screen = terminalSnapshot(ui.writes());
    // 关闭面板后旁支内容从屏幕消失，且从未进入静态流（最后一次全屏重写不含旁支内容）。
    expect(screen.lines.some(line => line.includes('旁支回答'))).toBe(false);
    const output = ui.writes();
    const lastClear = output.lastIndexOf('\u001b[2J');
    const rewrite = lastClear >= 0 ? output.slice(lastClear) : output;
    expect(rewrite).not.toContain('旁支回答');
  } finally { ui.unmount(); }
});

it('旁支面板打开期间主对话提交排队，关闭面板后按序补齐', async () => {
  const release = deferred<void>();
  const chatReply = vi.fn(async () => { await release.promise; return '主回答'; });
  const btwReply = vi.fn(async () => '旁支回答');
  const ui = render(<SessionApp options={options({ chatReply, btwReply })} />);
  await mounted();
  ui.stdin.write('主问题'); ui.stdin.write(KEYS.enter);
  await waitFor(() => frame(ui).includes('执行中'));
  ui.stdin.write('/btw 旁支问题'); ui.stdin.write(KEYS.enter);
  await waitFor(() => frame(ui).includes('旁支回答'));
  release.resolve();
  // 主任务在面板打开期间完成：提交排队，面板与缓冲区都看不到。
  await waitFor(() => !frame(ui).includes('执行中'));
  expect(frame(ui)).not.toContain('主回答');
  ui.stdin.write(KEYS.escape);
  await waitFor(() => frame(ui).includes('主回答'));
});

it('旁支请求进行中 Esc 只退出视图，请求继续完成后可回看', async () => {
  const release = deferred<void>();
  const chatReply = vi.fn(async () => '主回答');
  let btwSignal: AbortSignal | undefined;
  const btwReply = vi.fn()
    .mockImplementationOnce(async (_text: string, signal: AbortSignal) => {
      btwSignal = signal;
      await release.promise;
      return '迟到的旁支回答';
    })
    .mockImplementationOnce(async () => '第二轮旁支回答');
  const ui = render(<SessionApp options={options({ chatReply, btwReply })} />);
  await mounted();
  ui.stdin.write('主问题'); ui.stdin.write(KEYS.enter);
  await waitFor(() => frame(ui).includes('主回答'));
  ui.stdin.write('/btw 慢问题'); ui.stdin.write(KEYS.enter);
  await waitFor(() => frame(ui).includes('旁支提问进行中'));
  ui.stdin.write(KEYS.escape);
  await waitFor(() => frame(ui).includes('主回答'));
  expect(btwSignal!.aborted).toBe(false);
  release.resolve();
  await new Promise<void>((resolve) => setTimeout(resolve, 150));
  ui.stdin.write('/btw 新问题'); ui.stdin.write(KEYS.enter);
  await waitFor(() => frame(ui).includes('第二轮旁支回答'));
  expect(frame(ui)).toContain('迟到的旁支回答');
  expect(frame(ui)).toContain('慢问题');
});

it('/clear 退出旁支视图并清空旁支历史', async () => {
  let round = 0;
  const btwReply = vi.fn(async () => `旁支回答${++round}`);
  const runSlashCommand = vi.fn(async (tokens: string[]) => tokens[0] === 'clear'
    ? { kind: 'clear' as const }
    : { kind: 'log' as const, code: 0, lines: [] });
  const ui = render(<SessionApp options={options({ btwReply, runSlashCommand })} />);
  await mounted();
  ui.stdin.write('/btw 旧问题'); ui.stdin.write(KEYS.enter);
  await waitFor(() => frame(ui).includes('旁支回答1'));
  await waitFor(() => !frame(ui).includes('旁支提问进行中'));
  ui.stdin.write('/clear'); ui.stdin.write(KEYS.enter);
  await waitFor(() => frame(ui).includes('已清空对话历史'));
  expect(frame(ui)).not.toContain('旁支回答1');
  ui.stdin.write('/btw 新问题'); ui.stdin.write(KEYS.enter);
  await waitFor(() => frame(ui).includes('旁支回答2'));
  expect(frame(ui)).not.toContain('旧问题');
});

it('同一时间只允许一个旁支请求，重复 /btw 被拒绝', async () => {
  const btwRelease = deferred<void>();
  const btwReply = vi.fn(async () => { await btwRelease.promise; return '第一条旁支回答'; });
  const ui = render(<SessionApp options={options({ btwReply })} />);
  await mounted();
  ui.stdin.write('/btw 第一个'); ui.stdin.write(KEYS.enter);
  await waitFor(() => btwReply.mock.calls.length === 1);
  ui.stdin.write('/btw 第二个'); ui.stdin.write(KEYS.enter);
  await waitFor(() => frame(ui).includes('旁支提问进行中'));
  expect(btwReply).toHaveBeenCalledTimes(1);
  btwRelease.resolve();
  await waitFor(() => frame(ui).includes('第一条旁支回答'));
});

it('执行中输入普通文本仍被丢弃，不发起聊天或旁支请求', async () => {
  const release = deferred<void>();
  const chatReply = vi.fn(async () => { await release.promise; return '主回答'; });
  const btwReply = vi.fn(async () => '旁支回答');
  const ui = render(<SessionApp options={options({ chatReply, btwReply })} />);
  await mounted();
  ui.stdin.write('主问题'); ui.stdin.write(KEYS.enter);
  await waitFor(() => frame(ui).includes('执行中'));
  ui.stdin.write('插话'); ui.stdin.write(KEYS.enter);
  await new Promise<void>((resolve) => setTimeout(resolve, 50));
  expect(chatReply).toHaveBeenCalledTimes(1);
  expect(btwReply).not.toHaveBeenCalled();
  release.resolve();
  await waitFor(() => frame(ui).includes('主回答'));
});

it.each([['/btw'], ['/btw   ']])('%j 不带问题时只显示用法，不调用模型', async (text) => {
  const btwReply = vi.fn(async () => '不应调用');
  const ui = render(<SessionApp options={options({ btwReply })} />);
  await mounted();
  ui.stdin.write(text); ui.stdin.write(KEYS.enter);
  await waitFor(() => frame(ui).includes('用法：/btw <问题>'));
  expect(btwReply).not.toHaveBeenCalled();
});

it('/btwx 等相近命令不被识别为旁支提问', async () => {
  const btwReply = vi.fn(async () => '不应调用');
  const runSlashCommand = vi.fn(async () => ({ kind: 'log' as const, code: 2, lines: ['未知命令'] }));
  const ui = render(<SessionApp options={options({ btwReply, runSlashCommand })} />);
  await mounted();
  ui.stdin.write('/btwx'); ui.stdin.write(KEYS.enter);
  await waitFor(() => frame(ui).includes('未知命令'));
  expect(btwReply).not.toHaveBeenCalled();
});

it('Ctrl+C 优先取消旁支请求，主操作继续进行', async () => {
  const release = deferred<void>();
  const chatReply = vi.fn(async () => { await release.promise; return '主回答'; });
  let btwSignal: AbortSignal | undefined;
  const btwReply = vi.fn(async (_text: string, signal: AbortSignal) => {
    btwSignal = signal;
    await new Promise<void>((_resolve, reject) => {
      signal.addEventListener('abort', () => reject(Object.assign(new Error('已取消'), { name: 'AbortError' })), { once: true });
    });
    return '不应返回';
  });
  const ui = render(<SessionApp options={options({ chatReply, btwReply })} />);
  await mounted();
  ui.stdin.write('主问题'); ui.stdin.write(KEYS.enter);
  await waitFor(() => frame(ui).includes('执行中'));
  ui.stdin.write('/btw 旁支'); ui.stdin.write(KEYS.enter);
  await waitFor(() => Boolean(btwSignal));
  ui.stdin.write('\u0003');
  await waitFor(() => frame(ui).includes('旁支提问已取消'));
  expect(btwSignal!.aborted).toBe(true);
  release.resolve();
  // 旁支视图不显示主对话，Esc 返回后主任务结果才可见。
  ui.stdin.write(KEYS.escape);
  await waitFor(() => frame(ui).includes('主回答'));
});

it('旁支问答不写入会话存档，也不进入后续主对话请求', async () => {
  const { root } = await createProject();
  const home = path.join(root, 'user');
  const model = scriptedModel([{ text: '旁支回答' }, { text: '主回答' }, { text: '测试标题' }]);
  const run = vi.spyOn(tui, 'runSession').mockResolvedValue(0);
  try {
    await sessionCommand({ command: 'session', project: root, open: false }, () => {}, { userConfigHome: home, session: { isTTY: true }, modelOptions: { factories: { openai: () => model } } });
    const ui = render(<SessionApp options={{ ...run.mock.calls[0]![0] }} />);
    Object.defineProperty(ui.stdout, 'rows', { value: 45, configurable: true });
    ui.stdout.emit('resize');
    await mounted();
    const id = () => /会话 ID：([a-f0-9-]{36})/.exec(frame(ui))?.[1];
    await waitFor(() => Boolean(id()));
    // 面板打开期间用量行被覆盖，先捕获会话 ID 再打开面板。
    const sessionId = id()!;
    ui.stdin.write('/btw 旁支问题'); ui.stdin.write(KEYS.enter);
    await waitFor(() => frame(ui).includes('旁支回答'));
    // 旁支问答不入档：会话仍无有效修订，也没有生成标题。
    expect(await new SessionStore(root, home).load(sessionId)).toBeNull();
    expect(await new SessionStore(root, home).title(sessionId)).toBeNull();
    // 用量按 btw 命令归入当前会话。
    const { directory } = await projectUsageLocation(root, home);
    await vi.waitFor(async () => { expect((await readdir(directory).catch(() => [])).length).toBeGreaterThan(0); });
    const events = await Promise.all((await readdir(directory)).map(async file => JSON.parse(await readFile(path.join(directory, file), 'utf8'))));
    expect(events).toEqual([expect.objectContaining({ command: 'btw', sessionId })]);
    // 旁支视图只承载旁支内容，按 Esc 回到主对话后再继续主聊天。
    ui.stdin.write(KEYS.escape);
    await waitFor(() => !frame(ui).includes('后台更新等待中'));
    ui.stdin.write('主问题'); ui.stdin.write(KEYS.enter);
    // 等回复出现且执行收尾完成（busy 结束），避免用量写盘与清理竞争。
    await waitFor(() => frame(ui).includes('主回答') && !frame(ui).includes('Ctrl+C 中断'));
    // 主对话请求不含旁支问答。
    expect(JSON.stringify(model.doGenerateCalls[1]!.prompt)).not.toMatch(/旁支问题|旁支回答/);
  } finally { run.mockRestore(); }
});

it('真实宿主下 Ctrl+C 取消旁支请求显示已取消而非失败', async () => {
  const { root } = await createProject();
  const home = path.join(root, 'user');
  const model = scriptedModel([]);
  vi.spyOn(model, 'doGenerate').mockImplementation(async (options) => {
    await new Promise<void>((_resolve, reject) => {
      options.abortSignal?.addEventListener('abort', () => reject(Object.assign(new Error('This operation was aborted'), { name: 'AbortError' })), { once: true });
    });
    throw new Error('不应执行');
  });
  const run = vi.spyOn(tui, 'runSession').mockResolvedValue(0);
  try {
    await sessionCommand({ command: 'session', project: root, open: false }, () => {}, { userConfigHome: home, session: { isTTY: true }, resilience: { retries: 0 }, modelOptions: { factories: { openai: () => model } } });
    const ui = render(<SessionApp options={{ ...run.mock.calls[0]![0] }} />);
    Object.defineProperty(ui.stdout, 'rows', { value: 45, configurable: true });
    ui.stdout.emit('resize');
    await mounted();
    ui.stdin.write('/btw 慢问题'); ui.stdin.write(KEYS.enter);
    await waitFor(() => frame(ui).includes('旁支提问进行中'));
    ui.stdin.write('\u0003');
    await waitFor(() => frame(ui).includes('旁支提问已取消'));
    expect(frame(ui)).not.toContain('旁支提问失败');
  } finally { run.mockRestore(); }
});

it('/clear 前中止并等待在途旁支请求，旧问答不落入新会话', async () => {
  const { root } = await createProject();
  const home = path.join(root, 'user');
  const model = scriptedModel([{ hang: true }, { text: '新会话回答' }]);
  const run = vi.spyOn(tui, 'runSession').mockResolvedValue(0);
  try {
    await sessionCommand({ command: 'session', project: root, open: false }, () => {}, { userConfigHome: home, session: { isTTY: true }, resilience: { retries: 0 }, modelOptions: { factories: { openai: () => model } } });
    const ui = render(<SessionApp options={{ ...run.mock.calls[0]![0] }} />);
    Object.defineProperty(ui.stdout, 'rows', { value: 45, configurable: true });
    ui.stdout.emit('resize');
    await mounted();
    ui.stdin.write('/btw 旧问题'); ui.stdin.write(KEYS.enter);
    await waitFor(() => frame(ui).includes('旁支提问进行中'));
    // 等到模型调用真正开始后再切换，确保在途请求被中止而不是在加载配置阶段被跳过。
    await waitFor(() => model.doGenerateCalls.length === 1);
    ui.stdin.write('/clear'); ui.stdin.write(KEYS.enter);
    await waitFor(() => frame(ui).includes('已清空对话历史'));
    expect(frame(ui)).not.toContain('/btw 旧问题');
    ui.stdin.write('/btw 新问题'); ui.stdin.write(KEYS.enter);
    await waitFor(() => frame(ui).includes('新会话回答'));
    expect(JSON.stringify(model.doGenerateCalls[1]!.prompt)).not.toContain('旧问题');
  } finally { run.mockRestore(); }
});

it('/exit 等待在途旁支请求收尾后再退出', async () => {
  const events: string[] = [];
  let btwSignal: AbortSignal | undefined;
  const btwReply = vi.fn(async (_text: string, signal: AbortSignal) => {
    btwSignal = signal;
    await new Promise<void>((_resolve, reject) => {
      signal.addEventListener('abort', () => {
        events.push('btw-aborted');
        reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
      }, { once: true });
    });
    return '不应返回';
  });
  const runSlashCommand = vi.fn(async (tokens: string[]) => tokens[0] === 'exit'
    ? { kind: 'exit' as const }
    : { kind: 'log' as const, code: 0, lines: [] });
  const ui = render(<SessionApp options={options({ btwReply, runSlashCommand })} />);
  await mounted();
  ui.stdin.write('/btw 慢问题'); ui.stdin.write(KEYS.enter);
  await waitFor(() => Boolean(btwSignal));
  ui.stdin.write('/exit'); ui.stdin.write(KEYS.enter);
  await waitFor(() => exit.mock.calls.length > 0);
  expect(events).toEqual(['btw-aborted']);
  expect(exit).toHaveBeenCalledWith(0);
});

it('外部退出信号取消在途旁支请求并等待收尾后退出', async () => {
  const events: string[] = [];
  let btwSignal: AbortSignal | undefined;
  const controller = new AbortController();
  const btwReply = vi.fn(async (_text: string, signal: AbortSignal) => {
    btwSignal = signal;
    await new Promise<void>((_resolve, reject) => {
      signal.addEventListener('abort', () => {
        events.push('aborted');
        reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
      }, { once: true });
    });
    return '不应返回';
  });
  const ui = render(<SessionApp options={{ ...options({ btwReply }), signal: controller.signal }} />);
  await mounted();
  ui.stdin.write('/btw 慢问题'); ui.stdin.write(KEYS.enter);
  await waitFor(() => Boolean(btwSignal));
  controller.abort();
  await waitFor(() => exit.mock.calls.length > 0);
  expect(events).toEqual(['aborted']);
  expect(exit).toHaveBeenCalledWith(2);
});

it('旁支提问用量收尾失败时提示统计不完整', async () => {
  const btwReply = vi.fn(async (_text: string, _signal: AbortSignal, _onProgress?: SessionProgress, registerSettle?: RegisterSessionSettle) => {
    registerSettle?.(async () => { throw new Error('收尾失败'); });
    return '旁支回答';
  });
  const ui = render(<SessionApp options={options({ btwReply })} />);
  await mounted();
  ui.stdin.write('/btw 问题'); ui.stdin.write(KEYS.enter);
  await waitFor(() => frame(ui).includes('用量收尾失败，本次统计不完整'));
});

it('后续 /btw 引用之前的旁支问答', async () => {
  const { root } = await createProject();
  const home = path.join(root, 'user');
  const model = scriptedModel([{ text: '旁支回答一' }, { text: '旁支回答二' }]);
  const run = vi.spyOn(tui, 'runSession').mockResolvedValue(0);
  try {
    await sessionCommand({ command: 'session', project: root, open: false }, () => {}, { userConfigHome: home, session: { isTTY: true }, modelOptions: { factories: { openai: () => model } } });
    const ui = render(<SessionApp options={{ ...run.mock.calls[0]![0] }} />);
    Object.defineProperty(ui.stdout, 'rows', { value: 45, configurable: true });
    ui.stdout.emit('resize');
    await mounted();
    ui.stdin.write('/btw 旁支问题一'); ui.stdin.write(KEYS.enter);
    await waitFor(() => frame(ui).includes('旁支回答一'));
    // 等上一轮旁支请求连同用量收尾完全结束，避免撞上“进行中”拒绝。
    await waitFor(() => !frame(ui).includes('旁支提问进行中'));
    ui.stdin.write('/btw 旁支问题二'); ui.stdin.write(KEYS.enter);
    await waitFor(() => frame(ui).includes('旁支回答二'));
    const second = JSON.stringify(model.doGenerateCalls[1]!.prompt);
    expect(second).toContain('旁支问题一');
    expect(second).toContain('旁支回答一');
    expect(second).toContain('旁支问题二');
  } finally { run.mockRestore(); }
});

it('只读会话仍可进行旁支提问', async () => {
  const { root } = await createProject();
  const home = path.join(root, 'user');
  const store = new SessionStore(root, home);
  const target = randomUUID();
  await store.append(target, 0, { kind: 'begin', operation: 'chat', input: '旧问题' });
  const { directory } = await projectUsageLocation(root, home);
  // 写入无法解析的修订 2，使恢复后的会话只读。
  await writeFile(path.join(directory, '..', 'sessions', target, '2.json'), '{');
  const model = scriptedModel([{ text: '只读旁支回答' }]);
  const run = vi.spyOn(tui, 'runSession').mockResolvedValue(0);
  try {
    await sessionCommand({ command: 'session', project: root, open: false }, () => {}, { userConfigHome: home, session: { isTTY: true }, modelOptions: { factories: { openai: () => model } } });
    const ui = render(<SessionApp options={{ ...run.mock.calls[0]![0] }} />);
    Object.defineProperty(ui.stdout, 'rows', { value: 45, configurable: true });
    ui.stdout.emit('resize');
    await mounted();
    ui.stdin.write(`/resume ${target}`); ui.stdin.write(KEYS.enter);
    await waitFor(() => frame(ui).includes('只读'));
    ui.stdin.write('/btw 旁支问题'); ui.stdin.write(KEYS.enter);
    await waitFor(() => frame(ui).includes('只读旁支回答'));
    expect(model.doGenerateCalls).toHaveLength(1);
  } finally { run.mockRestore(); }
});
