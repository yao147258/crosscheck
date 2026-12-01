import { expect, it, afterEach } from 'vitest';
import { readdir, readFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { projectUsageLocation, type UsageEvent } from '@crosscheck/models';
import { scriptedModel } from '../../agent/src/testing/scripted-model';
import { cleanupProjects, createProject } from '../../tui/test/fixture';
import { appendBtwExchange, BTW_HISTORY_LIMIT, btwReply, type BtwExchange } from '../src/session';
import { FIXED_CHAT_SYSTEM } from '../src/chat-context';

afterEach(async () => { await cleanupProjects(); });

const context = {
  turns: [
    { role: 'user' as const, content: '主问题', begin: 1 },
    { role: 'assistant' as const, content: '主回答', begin: 1 },
  ],
};

async function usageEvents(project: string, home = path.join(project, 'user')): Promise<UsageEvent[]> {
  const { directory } = await projectUsageLocation(project, home);
  const files = await readdir(directory).catch(error => { if (error.code === 'ENOENT') return []; throw error; });
  return Promise.all(files.map(async file => JSON.parse(await readFile(path.join(directory, file), 'utf8'))));
}

it('旁支提问携带主对话、旁支历史与本轮问题，快照只附着本轮，账本按 btw 命令单列', async () => {
  const { root } = await createProject();
  const sessionId = randomUUID();
  const model = scriptedModel([{ text: '旁支回答' }]);
  const reply = await btwReply(root, context, [{ question: '旁支问题一', answer: '旁支回答一' }], '旁支问题二', '{"profilePending":1}',
    { userConfigHome: path.join(root, 'user'), usageContext: { sessionId, warn: () => {} }, modelOptions: { env: {}, factories: { openai: () => model } } }, new AbortController().signal);
  expect(reply).toEqual({ question: '旁支问题二', answer: '旁支回答' });
  const prompt = model.doGenerateCalls[0]!.prompt;
  // 固定系统指令保持只读助手语义；旁支问答与普通聊天共享同一组只读工具。
  expect(prompt[0]).toMatchObject({ role: 'system', content: FIXED_CHAT_SYSTEM });
  expect((model.doGenerateCalls[0]!.tools ?? []).map((item) => item.name)).toHaveLength(7);
  const text = JSON.stringify(prompt);
  for (const expected of ['主问题', '主回答', '旁支问题一', '旁支回答一', '旁支问题二', 'profilePending']) expect(text).toContain(expected);
  const events = await usageEvents(root);
  expect(events).toEqual([expect.objectContaining({ command: 'btw', purpose: 'request', role: 'planner', status: 'success', sessionId })]);
});

it('旁支历史最多保留 20 条，超出淘汰最旧', () => {
  let history: BtwExchange[] = [];
  for (let index = 1; index <= 25; index++) history = appendBtwExchange(history, { question: `问${index}`, answer: `答${index}` });
  expect(BTW_HISTORY_LIMIT).toBe(20);
  expect(history).toHaveLength(20);
  expect(history[0]).toEqual({ question: '问6', answer: '答6' });
  expect(history.at(-1)).toEqual({ question: '问25', answer: '答25' });
});

it('旁支提问的主对话、旁支历史、本轮输入与回答都经过脱敏', async () => {
  const { root } = await createProject();
  const model = scriptedModel([{ text: '{"Set-Cookie":"private-btw-cookie"}' }, { text: '第二个回答' }]);
  const deps = { modelOptions: { factories: { openai: () => model } } };
  const first = await btwReply(root, { turns: [{ role: 'user', content: '{"Cookie":"private-btw-history"}', begin: 1 }] },
    [{ question: '{"Authorization":"private-btw-old"}', answer: '旧回答' }], '{"Authorization":"private-btw-input"}', undefined,
    deps, new AbortController().signal);
  expect(JSON.stringify(model.doGenerateCalls[0]?.prompt)).not.toMatch(/private-btw-cookie|private-btw-history|private-btw-old|private-btw-input/);
  expect(first.answer).toBe('{"Set-Cookie":"[REDACTED]"}');
  // 返回的问题是脱敏后的发送形态：作为后续旁支历史再次发送时不会带出原值。
  expect(first.question).not.toContain('private-btw-input');
  await btwReply(root, { turns: [] }, [first], '追问', undefined, deps, new AbortController().signal);
  expect(JSON.stringify(model.doGenerateCalls[1]?.prompt)).not.toMatch(/private-btw-input|private-btw-cookie/);
});
