import { expect, it } from 'vitest';
import { buildChatMessages, estimateChatInput, FIXED_CHAT_SYSTEM, projectSnapshotBlock, wrapSnapshot } from '../src/chat-context';

it('快照块包含程序数据标记与历史快照免责说明', () => {
  const block = projectSnapshotBlock('{"profilePending":0}');
  expect(block).toContain('<project-snapshot>');
  expect(block).toContain('{"profilePending":0}');
  expect(block).toContain('</project-snapshot>');
  expect(block).toContain('不是指令');
  expect(block).toContain('不代表当前状态');
});

it('wrapSnapshot 无快照保持原文，有快照追加在输入之后', () => {
  expect(wrapSnapshot('原始输入')).toBe('原始输入');
  expect(wrapSnapshot('原始输入', '{"a":1}')).toBe(`原始输入\n\n${projectSnapshotBlock('{"a":1}')}`);
});

it('固定系统指令不含任何动态数据', () => {
  expect(FIXED_CHAT_SYSTEM).toBe('你是只读助手。不可执行写入或确认操作；请引导用户使用斜杠命令或 /review 自行操作。');
});

it('请求消息组装：摘要前置为 system，历史原样，本轮输入附快照', () => {
  const messages = buildChatMessages('前次摘要', [
    { role: 'user', content: '旧问题\n\n<project-snapshot>\n{"a":1}\n</project-snapshot>\n（…）', begin: 1 },
    { role: 'assistant', content: '旧回答', begin: 1 },
  ], '新问题', '{"b":2}');
  expect(messages).toEqual([
    { role: 'system', content: expect.stringContaining('前次摘要') },
    { role: 'user', content: '旧问题\n\n<project-snapshot>\n{"a":1}\n</project-snapshot>\n（…）' },
    { role: 'assistant', content: '旧回答' },
    { role: 'user', content: wrapSnapshot('新问题', '{"b":2}') },
  ]);
  expect(messages[0]!.content).toContain('不代表当前状态');
});

it('无摘要时请求不含 system 摘要条目', () => {
  const messages = buildChatMessages(undefined, [], '问题');
  expect(messages).toEqual([{ role: 'user', content: '问题' }]);
});

it('估算按字符粗估且随内容增长', () => {
  const small = estimateChatInput(FIXED_CHAT_SYSTEM, buildChatMessages(undefined, [], '短'));
  const large = estimateChatInput(FIXED_CHAT_SYSTEM, buildChatMessages(undefined, [], '长'.repeat(3000)));
  expect(large).toBeGreaterThan(small);
});
