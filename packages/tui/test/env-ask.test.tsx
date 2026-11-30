import { cleanup, render } from 'ink-testing-library';
import { afterEach, expect, it } from 'vitest';
import { EnvAskForm } from '../src/env-ask';
import { waitFor, KEYS } from './helpers';

afterEach(cleanup);
const frame = (ui: ReturnType<typeof render>) => ui.lastFrame() ?? '';
// 每次按键后让 React 完成一次渲染（useInput 闭包才拿到最新 stage），否则连发按键会被同一个旧闭包吞掉。
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

it('候选选择后按默认值提交单个环境', async () => {
  const answers: unknown[] = [];
  const ui = render(<EnvAskForm candidates={['http://localhost:8080']} onSubmit={(environments) => answers.push(environments)} onCancel={() => { throw new Error('不应取消'); }} onAbort={() => {}} />);
  await waitFor(() => frame(ui).includes('baseURL'));
  ui.stdin.write(KEYS.enter); await tick(); // 选用候选
  ui.stdin.write(KEYS.enter); await tick(); // 名称默认 localhost
  ui.stdin.write(KEYS.enter); await tick(); // healthcheck 默认 baseURL
  ui.stdin.write(KEYS.enter); await tick(); // 提交
  await waitFor(() => answers.length === 1);
  expect(answers[0]).toEqual([{ name: 'localhost', baseURL: 'http://localhost:8080', healthcheck: 'http://localhost:8080' }]);
});

it('Esc 取消、非法输入提示错误', async () => {
  const answers: unknown[] = [];
  let cancelled = false;
  const ui = render(<EnvAskForm candidates={[]} onSubmit={(environments) => answers.push(environments)} onCancel={() => { cancelled = true; }} onAbort={() => {}} />);
  await waitFor(() => frame(ui).includes('baseURL'));
  ui.stdin.write('e'); await tick();            // 手动输入模式
  ui.stdin.write('not-a-url'); await tick();
  ui.stdin.write(KEYS.enter); await tick();     // 非法 URL → 错误提示
  await waitFor(() => frame(ui).includes('baseURL 必须是'));
  ui.stdin.write(KEYS.escape); await tick();    // 取消
  await waitFor(() => cancelled);
  expect(answers).toHaveLength(0);
});

it('可连续添加多个环境后一次性提交', async () => {
  const answers: unknown[] = [];
  const ui = render(<EnvAskForm candidates={['http://localhost:8080', 'http://localhost:5173']} onSubmit={(environments) => answers.push(environments)} onCancel={() => {}} onAbort={() => {}} />);
  await waitFor(() => frame(ui).includes('baseURL'));
  ui.stdin.write(KEYS.enter); await tick();          // 第一环境：8080
  ui.stdin.write(KEYS.enter); await tick();          // 名称 localhost
  ui.stdin.write(KEYS.enter); await tick();          // healthcheck
  ui.stdin.write('y'); await tick(); // 继续添加（more 阶段 Enter 是提交，故此处只按 Y）
  ui.stdin.write(KEYS.downArrow); await tick(); ui.stdin.write(KEYS.enter); await tick(); // 第二环境：5173
  ui.stdin.write('admin'); await tick(); ui.stdin.write(KEYS.enter); await tick();        // 名称 admin
  ui.stdin.write(KEYS.enter); await tick();          // healthcheck
  ui.stdin.write(KEYS.enter); await tick();         // 提交
  await waitFor(() => answers.length === 1);
  expect(answers[0]).toEqual([
    { name: 'localhost', baseURL: 'http://localhost:8080', healthcheck: 'http://localhost:8080' },
    { name: 'admin', baseURL: 'http://localhost:5173', healthcheck: 'http://localhost:5173' },
  ]);
});
