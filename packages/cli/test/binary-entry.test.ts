import { expect, it } from 'vitest';
import { binaryMain } from '../src/main';

it('独立入口拒绝交互命令并提示会话用法', async () => {
  const logs: string[] = [];
  expect(await binaryMain(['init', '--project', '.'], { log: (line) => logs.push(line) })).toBe(2);
  expect(logs.join('\n')).toContain('仅在交互会话中可用');
  expect(logs.join('\n')).toContain('/init');
});

it('独立入口保留无头子集与帮助，HELP 不再列出交互命令用法', async () => {
  const logs: string[] = [];
  expect(await binaryMain(['--help'], { log: (line) => logs.push(line) })).toBe(0);
  const text = logs.join('\n');
  expect(text).toContain('crosscheck run');
  expect(text).toContain('crosscheck report');
  expect(text).toContain('crosscheck impact');
  expect(text).toContain('仅在交互会话中可用');
  expect(text).not.toContain('crosscheck init ');
  expect(text).not.toContain('crosscheck profile ');
});

it('未知命令仍按参数错误处理', async () => {
  const logs: string[] = [];
  expect(await binaryMain(['nonsense'], { log: (line) => logs.push(line) })).toBe(2);
  expect(logs.join('\n')).toContain('请选择');
});
