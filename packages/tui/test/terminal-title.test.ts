import { expect, it, vi } from 'vitest';
import {
  currentTitleState, restoreTerminalTitle, sessionProgress, sessionTitle, SPINNER_FRAMES, writeTerminalTitle,
} from '../src/title';

const fakeStream = (isTTY: boolean) => ({ isTTY, write: vi.fn() });

it('空闲时标签标题只显示程序名，不显示状态符号', () => {
  expect(sessionTitle('idle', 0)).toBe('Crosscheck');
});

it('运行中标签标题显示转圈符号，并按 tick 节流换帧', () => {
  expect(sessionTitle('running', 0)).toBe(`${SPINNER_FRAMES[0]} Crosscheck`);
  // 界面 tick 每 120ms 增长，标题每 4 tick（约 480ms）换一帧。
  expect(sessionTitle('running', 4)).toBe(`${SPINNER_FRAMES[1]} Crosscheck`);
  expect(sessionTitle('running', 4 * SPINNER_FRAMES.length)).toBe(`${SPINNER_FRAMES[0]} Crosscheck`);
});

it('完成后显示 ✓、失败后显示 ✗，并保持到下次执行', () => {
  expect(sessionTitle('done', 0)).toBe('✓ Crosscheck');
  expect(sessionTitle('failed', 0)).toBe('✗ Crosscheck');
});

it('进度序列与标签状态一致：运行中不确定、完成、失败红色、空闲清除', () => {
  expect(sessionProgress('running')).toBe('\x1b]9;4;3;0\x07');
  expect(sessionProgress('done')).toBe('\x1b]9;4;1;100\x07');
  expect(sessionProgress('failed')).toBe('\x1b]9;4;2;0\x07');
  expect(sessionProgress('idle')).toBe('\x1b]9;4;0;0\x07');
});

it('仅向 TTY 写标题与进度序列', () => {
  const tty = fakeStream(true);
  writeTerminalTitle('done', 0, tty as never);
  expect(tty.write).toHaveBeenCalledTimes(1);
  expect(tty.write).toHaveBeenCalledWith('\x1b]0;✓ Crosscheck\x07\x1b]9;4;1;100\x07');
  const piped = fakeStream(false);
  writeTerminalTitle('running', 0, piped as never);
  expect(piped.write).not.toHaveBeenCalled();
});

it('退出时清空标题并移除进度指示', () => {
  const tty = fakeStream(true);
  restoreTerminalTitle(tty as never);
  expect(tty.write).toHaveBeenCalledWith('\x1b]0;\x07\x1b]9;4;0;0\x07');
  const piped = fakeStream(false);
  restoreTerminalTitle(piped as never);
  expect(piped.write).not.toHaveBeenCalled();
});

it('审核或其他接管界面期间冻结标题状态', () => {
  expect(currentTitleState({ busy: true, btwRunning: false, suspended: true })).toBeUndefined();
  expect(currentTitleState({ busy: false, btwRunning: false, suspended: true, outcome: 'failed' })).toBeUndefined();
});

it('执行中优先显示运行态，空闲后沿用最近结果', () => {
  expect(currentTitleState({ busy: true, btwRunning: false, suspended: false })).toBe('running');
  expect(currentTitleState({ busy: false, btwRunning: true, suspended: false })).toBe('running');
  expect(currentTitleState({ busy: false, btwRunning: false, suspended: false })).toBe('idle');
  expect(currentTitleState({ busy: false, btwRunning: false, suspended: false, outcome: 'done' })).toBe('done');
  expect(currentTitleState({ busy: false, btwRunning: false, suspended: false, outcome: 'failed' })).toBe('failed');
});
