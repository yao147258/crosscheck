import { cleanup, render } from 'ink-testing-library';
import { afterEach, expect, it } from 'vitest';
import { StepFailedForm } from '../src/step-failed';
import { waitFor, KEYS } from './helpers';

afterEach(cleanup);
const frame = (ui: ReturnType<typeof render>) => ui.lastFrame() ?? '';
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

it('展示失败标题与红色错误详情，按 R 重试', async () => {
  const decisions: string[] = [];
  const ui = render(<StepFailedForm title="画像合成（auth.yaml）" reason="model-error" detail="HTTP 529：上游过载" allowSkip onDecision={(d) => decisions.push(d)} />);
  await waitFor(() => frame(ui).includes('画像合成'));
  expect(frame(ui)).toContain('model-error');
  expect(frame(ui)).toContain('HTTP 529：上游过载');
  expect(frame(ui)).toContain('S 跳过');
  ui.stdin.write('r'); await tick();
  await waitFor(() => decisions.length === 1);
  expect(decisions).toEqual(['retry']);
});

it('允许跳过时按 S 跳过，Esc 中断', async () => {
  const decisions: string[] = [];
  const ui = render(<StepFailedForm title="条款提炼（模块 M）" reason="budget" detail="步数预算耗尽" allowSkip onDecision={(d) => decisions.push(d)} />);
  await waitFor(() => frame(ui).includes('条款提炼'));
  ui.stdin.write('s'); await tick();
  await waitFor(() => decisions.length === 1);
  ui.stdin.write(KEYS.escape); await tick();
  await waitFor(() => decisions.length === 2);
  expect(decisions).toEqual(['skip', 'abort']);
});

it('单任务不渲染跳过选项，按 S 无效果，Ctrl+C 中断', async () => {
  const decisions: string[] = [];
  const ui = render(<StepFailedForm title="项目笔记生成" reason="model-error" detail="上游过载" allowSkip={false} onDecision={(d) => decisions.push(d)} />);
  await waitFor(() => frame(ui).includes('项目笔记'));
  expect(frame(ui)).not.toContain('S 跳过');
  ui.stdin.write('s'); await tick();
  ui.stdin.write('\u0003'); await tick();
  await waitFor(() => decisions.length === 1);
  expect(decisions).toEqual(['abort']);
});
