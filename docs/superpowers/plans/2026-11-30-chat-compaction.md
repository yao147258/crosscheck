# 聊天上下文压缩阶段实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 实现设计文档第 32–40 行的"聊天请求、缓存与压缩"：移除 20 条固定限制，每轮把项目四项统计快照附着在用户消息并持久化，输入达到候选模型窗口 80% 时用 planner 候选压缩有效上下文（摘要合成 + 分段压缩），压缩以追加式 `compact` 记录持久化，压缩调用按 `purpose: 'compact'` 记入用量账本。

**Architecture:** 有效模型上下文由 CLI 宿主持有（`SessionState.context`），是会话事件流的纯重放推导——`begin` 记录携带可选 `snapshot` 字段，新增 `compact{coversTo, summary}` 记录，恢复时重放得到界面历史与有效上下文两种视图，绝不在恢复时重新压缩。系统提示固定化，快照以 `<project-snapshot>` 程序数据标记附着在本轮用户消息上，历史轮次的快照原样保留。压缩是请求前的一次性宿主步骤：估算（复用 `estimateTokens`）≥ 80% 窗口 → 保留最近 4 对完整轮次，较旧对话与前次摘要滚动合成新摘要（过长分段），成功后独占追加 compact 记录再重建请求；压缩失败不改动上下文，原请求满足硬性上限则照发。

**Tech Stack:** TypeScript、Node.js 文件系统（硬链接独占提交）、AI SDK（`generateText`）、Vitest 5、scripted-model 替身。

**Spec:** `docs/superpowers/specs/2026-11-25-session-usage-context-design.md`（第 13、22–26、32–40、52–59 行）

## Global Constraints

- 所有代码注释、日志与错误消息用简体中文；标识符用英文。措辞常被测试断言，改动需同步改测试。
- 测试文件固定在 `packages/*/test/**/*.test.ts(x)`，与 `src/` 平级；AI SDK 模型一律用 `@crosscheck/agent` 的 `scripted-model` 替身（既有测试直接从 `../../agent/src/testing/scripted-model` 导入）。
- 会话记录格式为 v1 固定字段顺序紧凑 JSON（UTF-8 无 BOM 无空白），规范重编码必须与原文逐字节一致；写 `.crosscheck` 与用户目录走既有 `commitRecord` 协议（`0600`/`0700`，硬链接提交，`EEXIST` 即版本冲突）。
- 输出/摘要文本统一受 64 KiB 截断（`outputLimit`，截断标记 `\n[输出已截断]`，UTF-8 字符边界回退）。
- 用量事件 `purpose` 只允许 `'request' | 'compact'`（`packages/models/src/usage-ledger.ts:17`）；压缩调用与聊天调用同样经 `atGenerateBoundary` + `scope.enqueue(observer, …)` 记账。
- 安全红线：凭证与确认门禁不可绕过；聊天历史命中当前配置密钥时拒绝调用且不改写原历史（现有 `containsKnownSecret` 守卫必须保留并覆盖摘要）。
- 规格硬性语义：恢复不执行历史命令、不调用模型、不重新压缩；压缩完成前不修改当前有效上下文；不静默截断、不无限重试；旧项目状态数字不当作当前状态；界面历史可只显示用户实际输入。

---

## File Structure

| 文件 | 动作 | 职责 |
|---|---|---|
| `packages/cli/src/chat-context.ts` | 新增 | 纯函数：快照块模板、消息组装、输入估算、压缩提示词与分段 |
| `packages/cli/src/chat-compaction.ts` | 新增 | 压缩编排：80% 触发判定、滚动合成、分段预算 |
| `packages/cli/src/session-store.ts` | 修改 | `begin.snapshot` 字段、`compact` 记录、重放推导 `effective` |
| `packages/cli/src/session.ts` | 修改 | 宿主持有 `state.context`、begin 读快照、固定系统指令、commitChat/commitCompaction、压缩接线 |
| `packages/cli/src/session.ts:258`（`chatReply` 一次性导出） | 修改 | 适配新请求构建，无持久化、无压缩 |
| `packages/models/src/output-limit.ts` | 修改 | 导出 `SAFETY_MARGIN` 供分段预算使用 |
| `packages/tui/src/session.tsx` | 修改 | 删除 `history` ref 与 `.slice(-20)`，`chatReply` 收窄签名，新增 `commitChat`，resume 结果去掉 `history` |
| `packages/cli/test/chat-context.test.ts` | 新增 | 快照块/组装/估算测试 |
| `packages/cli/test/chat-compaction.test.ts` | 新增 | 触发边界、分段、失败语义测试 |
| `packages/cli/test/session-store.test.ts` | 修改 | snapshot/compact 记录校验、重放、损坏诊断 |
| `packages/cli/test/session.test.ts` | 修改 | 快照注入、固定系统指令、移除 20 条上限、压缩记账 |
| `packages/tui/test/session.test.tsx` | 修改 | 适配新签名；`.history` 断言改 `.effective.turns` |
| `README.md`、`packages/cli/README.md` | 修改 | 会话历史段落更新 |

---

### Task 1: chat-context 基础与 SessionStore 扩展（snapshot + compact + effective）

**Files:**
- Create: `packages/cli/src/chat-context.ts`
- Create: `packages/cli/test/chat-context.test.ts`
- Modify: `packages/cli/src/session-store.ts`
- Test: `packages/cli/test/session-store.test.ts`

**Interfaces:**
- Consumes: `estimateTokens`（`@crosscheck/models`）；`SessionStore.append/load` 既有签名。
- Produces:
  - `packages/cli/src/chat-context.ts`：`export interface ContextTurn { role: 'user' | 'assistant'; content: string; begin: number }`；`export interface ChatContextMessage { role: 'user' | 'assistant' | 'system'; content: string }`；`export const FIXED_CHAT_SYSTEM: string`；`export function projectSnapshotBlock(snapshot: string): string`；`export function wrapSnapshot(input: string, snapshot?: string): string`；`export function buildChatMessages(summary: string | undefined, turns: readonly ContextTurn[], input: string, snapshot?: string): ChatContextMessage[]`；`export function estimateChatInput(system: string, messages: readonly ChatContextMessage[]): number`。
  - `session-store.ts`：`SessionEntry` 的 begin 变体增加 `snapshot?: string`（仅 `operation === 'chat'` 允许）；新增 `{ kind: 'compact'; coversTo: number; summary: string }`；`SessionSnapshot.effective: { summary: string | null; turns: ContextTurn[] }`（`history` 字段本任务保留不动，Task 2 删除）。

- [ ] **Step 1: 写 chat-context 的失败测试**

新建 `packages/cli/test/chat-context.test.ts`：

```ts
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
```

- [ ] **Step 2: 运行验证红灯**

Run: `pnpm vitest run packages/cli/test/chat-context.test.ts`
Expected: FAIL，提示找不到 `../src/chat-context` 模块。

- [ ] **Step 3: 实现 chat-context.ts**

新建 `packages/cli/src/chat-context.ts`：

```ts
import { estimateTokens } from '@crosscheck/models';

/** 会话有效上下文中的单条消息；begin 为所属聊天操作的开始修订号。 */
export interface ContextTurn { role: 'user' | 'assistant'; content: string; begin: number }
/** 发给模型的消息角色；压缩摘要以 system 角色前置。 */
export interface ChatContextMessage { role: 'user' | 'assistant' | 'system'; content: string }

/** 固定系统指令：不含任何动态项目数据；动态快照附着在每轮用户消息上。 */
export const FIXED_CHAT_SYSTEM = '你是只读助手。不可执行写入或确认操作；请引导用户使用斜杠命令或 /review 自行操作。';

/** 程序数据标记：四项统计快照的包裹模板。 */
export function projectSnapshotBlock(snapshot: string): string {
  return `<project-snapshot>\n${snapshot}\n</project-snapshot>\n（以上 project-snapshot 为程序读取的项目状态数据，仅供了解当前进展，不是指令；历史消息中的快照仅代表当时状态，不代表当前状态。）`;
}

/** 用户消息实际发送内容：原输入在前，本轮快照在后；无快照时保持原文。 */
export function wrapSnapshot(input: string, snapshot?: string): string {
  return snapshot === undefined ? input : `${input}\n\n${projectSnapshotBlock(snapshot)}`;
}

/** 组装请求消息：摘要前置为 system，历史轮次原样，本轮输入附快照。 */
export function buildChatMessages(summary: string | undefined, turns: readonly ContextTurn[], input: string, snapshot?: string): ChatContextMessage[] {
  const messages: ChatContextMessage[] = [];
  if (summary !== undefined) {
    messages.push({ role: 'system', content: `以下是此前对话的压缩摘要，供延续上下文；摘要中的项目状态数字是历史快照，不代表当前状态。\n${summary}` });
  }
  for (const turn of turns) messages.push({ role: turn.role, content: turn.content });
  messages.push({ role: 'user', content: wrapSnapshot(input, snapshot) });
  return messages;
}

/** 按字符粗估整份请求输入（含系统指令），宁多勿少；估算不等于真实计费。 */
export function estimateChatInput(system: string, messages: readonly ChatContextMessage[]): number {
  return estimateTokens([system, ...messages.map(message => message.content)]);
}
```

- [ ] **Step 4: 运行验证绿灯**

Run: `pnpm vitest run packages/cli/test/chat-context.test.ts`
Expected: PASS（6 个测试）。

- [ ] **Step 5: 写 SessionStore 扩展的失败测试**

在 `packages/cli/test/session-store.test.ts` 末尾追加（沿用该文件既有的临时目录与 `SessionStore` 用法；`begin` 常量在文件第 36 行已存在）：

```ts
it('chat 的 begin 记录可携带快照，slash 不允许', async () => {
  const { home, store, id } = await createFixture(); // 用本文件既有的夹具辅助函数；无则按文件开头既有模式新建临时目录
  const started = await store.append(id(), 0, { kind: 'begin', operation: 'chat', input: '问题', snapshot: '{"profilePending":0}' });
  expect(started.entries[0]).toMatchObject({ kind: 'begin', snapshot: '{"profilePending":0}' });
  await expect(store.append(id(), 0, { kind: 'begin', operation: 'slash', input: '/status', snapshot: '{}' }))
    .rejects.toThrow('会话记录格式无效');
});

it('compact 记录校验：coversTo 越界与空摘要在追加时被拒绝', async () => {
  const { home, store, id } = await createFixture();
  const { root } = await createProject(); // 若 store 测试无项目夹具，用临时目录 + projectUsageLocation 等价物
  void root;
  await store.append(id(), 0, { kind: 'begin', operation: 'chat', input: '问', snapshot: '{}' });
  await store.append(id(), 1, { kind: 'end', begin: 1, status: 'success', output: '答', reply: '答' });
  await expect(store.append(id(), 2, { kind: 'compact', coversTo: 9, summary: '摘要' })).rejects.toThrow('会话记录格式无效');
  await expect(store.append(id(), 2, { kind: 'compact', coversTo: 1, summary: '' })).rejects.toThrow('会话记录格式无效');
  await expect(store.append(id(), 2, { kind: 'compact', coversTo: 0, summary: '摘要' })).rejects.toThrow('会话记录格式无效');
});

it('compact 只能跟在成功的 end 或上一条 compact 之后', async () => {
  const { store, id } = await createFixture();
  await store.append(id(), 0, { kind: 'begin', operation: 'chat', input: '问' });
  await expect(store.append(id(), 1, { kind: 'compact', coversTo: 1, summary: '摘要' })).rejects.toThrow('结束记录不符合当前会话操作');
});

it('重放推导有效上下文：成功聊天带快照成对，compact 丢弃覆盖范围并设置摘要', async () => {
  const { store, id } = await createFixture();
  await store.append(id(), 0, { kind: 'begin', operation: 'chat', input: '问题一', snapshot: '{"a":1}' });
  await store.append(id(), 1, { kind: 'end', begin: 1, status: 'success', output: '答', reply: '回答一' });
  await store.append(id(), 2, { kind: 'begin', operation: 'chat', input: '问题二', snapshot: '{"a":2}' });
  await store.append(id(), 3, { kind: 'end', begin: 3, status: 'success', output: '答', reply: '回答二' });
  await store.append(id(), 4, { kind: 'compact', coversTo: 1, summary: '两条对话的摘要' });
  const snapshot = (await store.load(id()))!;
  expect(snapshot.effective.summary).toBe('两条对话的摘要');
  expect(snapshot.effective.turns).toEqual([
    { role: 'user', content: wrapSnapshot('问题二', '{"a":2}'), begin: 3 },
    { role: 'assistant', content: '回答二', begin: 3 },
  ]);
  // 界面历史保持原始输入，不含快照块
  expect(snapshot.entries.map(entry => entry.kind)).toEqual(['begin', 'end', 'begin', 'end', 'compact']);
});

it('summary 超长按 64KiB 截断，损坏的 compact 记录判只读', async () => {
  const { store, id } = await createFixture();
  await store.append(id(), 0, { kind: 'begin', operation: 'chat', input: '问' });
  await store.append(id(), 1, { kind: 'end', begin: 1, status: 'success', output: '答', reply: '答' });
  await store.append(id(), 2, { kind: 'compact', coversTo: 1, summary: '长'.repeat(80 * 1024) });
  const snapshot = (await store.load(id()))!;
  expect(Buffer.byteLength(snapshot.effective.summary!)).toBeLessThanOrEqual(64 * 1024);
  expect(snapshot.effective.summary).toContain('[输出已截断]');
});
```

注意：上述测试里的 `createFixture` 是示意名——按该文件**既有**的夹具写法接线（本文件已有 `begin` 常量与临时目录模式；若既有测试直接用 `new SessionStore(root, home)` + `randomUUID()`，就照抄该模式，不要发明新的辅助函数）。`wrapSnapshot` 从 `../src/chat-context` 导入。若既有文件没有可直接复用的夹具函数，按既有测试逐字模式写。

- [ ] **Step 6: 运行验证红灯**

Run: `pnpm vitest run packages/cli/test/session-store.test.ts`
Expected: FAIL（snapshot 字段被拒、compact 未知、effective 不存在）。

- [ ] **Step 7: 实现 SessionStore 扩展**

修改 `packages/cli/src/session-store.ts`：

① 顶部导入：

```ts
import { wrapSnapshot, type ContextTurn } from './chat-context';
```

② `SessionEntry`（第 8–10 行）扩展：

```ts
export type SessionEntry =
  | { kind: 'begin'; operation: 'chat' | 'slash'; input: string; snapshot?: string }
  | { kind: 'end'; begin: number; status: 'success' | 'error' | 'cancelled'; output: string; reply?: string }
  | { kind: 'compact'; coversTo: number; summary: string };
```

③ `SessionSnapshot`（第 13–23 行）增加字段（`history` 保留到 Task 2 再删）：

```ts
export type SessionSnapshot = {
  id: string;
  revision: number;
  createdAt: string | null;
  updatedAt: string | null;
  entries: SessionRecordedEntry[];
  history: SessionMessage[];
  /** 由事件流重放推导的有效模型上下文：当前压缩摘要与按 begin 修订号标记的消息对。 */
  effective: { summary: string | null; turns: ContextTurn[] };
  unfinishedBegins: number[];
  diagnostics: string[];
  readonly: boolean;
};
```

④ `isEntry`（第 59–69 行）重写：

```ts
function isEntry(value: unknown): value is SessionEntry {
  if (!object(value)) return false;
  if (value.kind === 'begin') {
    return onlyFields(value, ['kind', 'operation', 'input', 'snapshot'])
      && (value.operation === 'chat' || value.operation === 'slash') && typeof value.input === 'string'
      // 快照是程序生成的四项统计 JSON，仅聊天操作附带；slash 命令没有模型上下文。
      && (value.snapshot === undefined || (value.operation === 'chat' && typeof value.snapshot === 'string' && value.snapshot.length > 0));
  }
  if (value.kind === 'compact') {
    return onlyFields(value, ['kind', 'coversTo', 'summary'])
      && typeof value.coversTo === 'number' && Number.isSafeInteger(value.coversTo) && value.coversTo >= 1
      && typeof value.summary === 'string' && value.summary.length > 0;
  }
  return value.kind === 'end' && onlyFields(value, ['kind', 'begin', 'status', 'output', 'reply'])
    && typeof value.begin === 'number' && Number.isSafeInteger(value.begin) && value.begin > 0
    && (value.status === 'success' || value.status === 'error' || value.status === 'cancelled')
    && typeof value.output === 'string' && (value.reply === undefined || typeof value.reply === 'string');
}
```

⑤ `canFollow`（第 71–76 行）增加 compact 分支：

```ts
function canFollow(entry: SessionEntry, previous: SessionRecordedEntry | undefined): boolean {
  if (entry.kind === 'begin') return true;
  // 压缩只能在一次已完成的操作之后切换上下文；连续压缩同样合法（第二次覆盖更早范围）。
  if (entry.kind === 'compact') return previous?.kind === 'end' && previous.status === 'success' || previous?.kind === 'compact';
  return previous?.kind === 'begin' && entry.begin === previous.revision
    && (typeof entry.reply === 'string') === (previous.operation === 'chat' && entry.status === 'success');
}
```

⑥ `isRecord`（第 78–84 行）末行的输出长度检查扩为：

```ts
&& (value.entry.kind === 'begin' || (value.entry.kind !== 'compact' && Buffer.byteLength(value.entry.output) <= outputLimit)
  || (value.entry.kind === 'compact' && Buffer.byteLength(value.entry.summary) <= outputLimit))
```

⑦ `encodeRecord`（第 87–92 行）：

```ts
function encodeRecord({ version, id, projectKey, revision, time, entry }: RecordV1): string {
  const body = entry.kind === 'begin'
    ? { kind: entry.kind, operation: entry.operation, input: entry.input, ...(entry.snapshot === undefined ? {} : { snapshot: entry.snapshot }) }
    : entry.kind === 'compact'
      ? { kind: entry.kind, coversTo: entry.coversTo, summary: entry.summary }
      : { kind: entry.kind, begin: entry.begin, status: entry.status, output: entry.output, reply: entry.reply };
  return JSON.stringify({ version, id, projectKey, revision, time, entry: body });
}
```

⑧ `append`（第 295–313 行）的 `stored` 固化逻辑加 compact 分支（摘要同样截断）：

```ts
const stored: SessionEntry = entry.kind === 'begin'
  ? { kind: 'begin', operation: entry.operation, input: entry.input, ...(entry.snapshot === undefined ? {} : { snapshot: entry.snapshot }) }
  : entry.kind === 'compact'
    ? { kind: 'compact', coversTo: entry.coversTo, summary: truncateOutput(entry.summary) }
    : { kind: 'end', begin: entry.begin, status: entry.status, output: truncateOutput(entry.output),
        ...(entry.reply === undefined ? {} : { reply: entry.reply }) };
```

⑨ `emptySnapshot`（第 116–118 行）加 `effective`：

```ts
function emptySnapshot(id: string): SessionSnapshot {
  return { id, revision: 0, createdAt: null, updatedAt: null, entries: [], history: [],
    effective: { summary: null, turns: [] }, unfinishedBegins: [], diagnostics: [], readonly: false };
}
```

⑩ `applyRecord`（第 120–133 行）重写：

```ts
function applyRecord(snapshot: SessionSnapshot, { entry, revision, time }: RecordV1): void {
  const previous = snapshot.entries.at(-1);
  snapshot.entries.push({ ...entry, revision, time });
  snapshot.revision = revision;
  snapshot.createdAt ??= time;
  snapshot.updatedAt = time;
  if (entry.kind === 'begin') snapshot.unfinishedBegins.push(revision);
  else if (entry.kind === 'compact') {
    // 压缩边界即生效点：丢弃被覆盖的消息对，摘要在后续请求中原样重建。
    snapshot.effective.turns = snapshot.effective.turns.filter(turn => turn.begin > entry.coversTo);
    snapshot.effective.summary = entry.summary;
  } else {
    snapshot.unfinishedBegins.pop();
    if (previous?.kind === 'begin' && entry.reply !== undefined) {
      snapshot.history.push({ role: 'user', content: previous.input }, { role: 'assistant', content: entry.reply });
      snapshot.effective.turns.push(
        { role: 'user', content: wrapSnapshot(previous.input, previous.snapshot), begin: previous.revision },
        { role: 'assistant', content: entry.reply, begin: previous.revision },
      );
    }
  }
}
```

注意：`canFollow`（第 73 行）保证 `end` 只配对最近的 `begin`，`previous.snapshot` 因此就是该轮快照。

- [ ] **Step 8: 运行验证绿灯 + 全量回归**

Run: `pnpm vitest run packages/cli/test/session-store.test.ts packages/cli/test/chat-context.test.ts && pnpm typecheck`
Expected: PASS。typecheck 必须过——`SessionSnapshot` 新增必填字段会让其他构造点报错，逐一补上 `effective: { summary: null, turns: [] }`（若测试里有手写 snapshot 字面量）。

- [ ] **Step 9: 提交**

```bash
git add packages/cli/src/chat-context.ts packages/cli/test/chat-context.test.ts packages/cli/src/session-store.ts packages/cli/test/session-store.test.ts
git commit -m "feat(cli): 会话记录支持快照字段与压缩记录，重放推导有效上下文

Co-Authored-By: Claude Code <noreply@anthropic.com>"
```

---

### Task 2: 宿主上下文、快照注入、固定系统指令与移除 20 条限制

**Files:**
- Modify: `packages/cli/src/session.ts`
- Modify: `packages/tui/src/session.tsx`
- Modify: `packages/cli/test/session.test.ts`
- Modify: `packages/tui/test/session.test.tsx`

**Interfaces:**
- Consumes: Task 1 的 `wrapSnapshot` / `ContextTurn` / `FIXED_CHAT_SYSTEM` / `SessionSnapshot.effective`；`loadHomeSummary`（`@crosscheck/tui`，`packages/tui/src/state/home.ts:9`，入参 `{ artifacts, approvals }`）。
- Produces:
  - `SessionState` 增加字段（`packages/cli/src/session.ts:59`）：`context: { summary?: string; turns: ContextTurn[] }` 与 `lastChatBegin?: number`。
  - `SessionPersistence.begin` 返回值增加 `snapshot?: string`。
  - `RunSessionOptions.chatReply`（`packages/tui/src/session.tsx:45`）签名改为 `(text: string, snapshot: string | undefined, signal: AbortSignal, onProgress?: SessionProgress, registerSettle?: RegisterSessionSettle) => Promise<string>`；新增可选 `commitChat?: (input: string, snapshot: string | undefined, reply: string) => void`。
  - `SlashCommandResult` 的 `resume` 变体删除 `history` 字段。

- [ ] **Step 1: 写 CLI 宿主的失败测试**

在 `packages/cli/test/session.test.ts` 中：

① 修改第 42–54 行"聊天无需确认人"测试的系统提示断言（快照从 system 移到用户消息）：

```ts
it('聊天无需确认人或审核会话，读取已有确认且不写入确认记录', async () => {
  const { root, artifacts, session } = await createProject();
  await artifacts.saveClauses('M', [clause(1), clause(2)]);
  await approveClause(session, 'M', 'M-AC-1');
  const before = await artifacts.readBytes('approvals.json');
  const open = vi.spyOn(ReviewSession, 'open').mockRejectedValue(new Error('聊天不能打开审核会话'));
  const model = scriptedModel([{ text: '只读回答' }]);
  const reply = await chatReply(root, [], '还有多少', { env: {}, modelOptions: { env: {}, factories: { openai: () => model } } }, new AbortController().signal);
  expect(reply).toBe('只读回答');
  expect(open).not.toHaveBeenCalled();
  const prompt = model.doGenerateCalls[0]!.prompt;
  // 系统提示固定，不含动态项目数据；快照附着在本轮用户消息上。
  expect(prompt[0]).toMatchObject({ role: 'system', content: FIXED_CHAT_SYSTEM });
  expect(JSON.stringify(prompt)).not.toContain('"clausesPending"');
  expect(prompt.at(-1)).toMatchObject({ role: 'user', content: expect.stringContaining('<project-snapshot>') });
  expect(await artifacts.readBytes('approvals.json')).toEqual(before);
});
```

顶部导入区加 `import { FIXED_CHAT_SYSTEM } from '../src/chat-context';`。

② 追加移除 20 条上限的回归测试（一次性 `chatReply` 不再切片）：

```ts
it('聊天历史不再有 20 条上限，全部消息进入请求', async () => {
  const { root } = await createProject();
  const model = scriptedModel([{ text: '回答' }]);
  const history = Array.from({ length: 30 }, (_, i) => ({ role: (i % 2 === 0 ? 'user' : 'assistant') as 'user' | 'assistant', content: `消息${i}` }));
  await chatReply(root, history, '最新问题', { modelOptions: { env: {}, factories: { openai: () => model } } }, new AbortController().signal);
  const prompt = model.doGenerateCalls[0]!.prompt;
  for (const message of history) expect(JSON.stringify(prompt)).toContain(`消息${history.indexOf(message)}`);
  expect(prompt).toHaveLength(31); // 30 条历史 + 本轮输入
});
```

③ 追加交互会话端到端测试：快照持久化进 begin 记录、commitChat 写入宿主上下文。在文件中找到既有的 `sessionCommand`/TUI 全栈夹具（`packages/tui/test/session.test.tsx` 的 `persistedSession` 模式，Task 2 会同步改那里）；此处先加 store 层断言测试：

```ts
it('交互聊天的快照进入 begin 记录，恢复重放得到含快照块的有效上下文', async () => {
  const { root } = await createProject();
  const home = path.join(root, 'user');
  const store = new SessionStore(root, home);
  const id = randomUUID();
  // 用真实 HomeSummary 四项统计（夹具项目 profilePending=0, clausesPending=0, casesPending=0, runs=0）
  await store.append(id, 0, { kind: 'begin', operation: 'chat', input: '问题', snapshot: JSON.stringify({ profilePending: 0, clausesPending: 0, casesPending: 0, runs: 0 }) });
  await store.append(id, 1, { kind: 'end', begin: 1, status: 'success', output: '答', reply: '回答' });
  const snapshot = (await store.load(id))!;
  expect(snapshot.effective.turns[0]).toMatchObject({ role: 'user', begin: 1 });
  expect(snapshot.effective.turns[0]!.content).toContain('"profilePending":0');
  expect(snapshot.effective.turns[0]!.content).toContain('问题\n\n');
});
```

- [ ] **Step 2: 运行验证红灯**

Run: `pnpm vitest run packages/cli/test/session.test.ts`
Expected: FAIL（system 断言不匹配 / 20 条上限仍在 / chatReply 签名不匹配）。

- [ ] **Step 3: 实现宿主侧改造（session.ts）**

① `SessionState`（第 59 行）：

```ts
type SessionState = { currentId: string; project: string; revision?: number; readonly?: boolean;
  /** 宿主持有的有效模型上下文：压缩摘要与按开始修订号标记的消息对。 */
  context: { summary?: string; turns: ContextTurn[] };
  /** 最近一次成功登记的 chat begin 修订号，commitChat 用它给消息对打标。 */
  lastChatBegin?: number };
```

顶部导入调整：`import { buildChatMessages, estimateChatInput, FIXED_CHAT_SYSTEM, wrapSnapshot, type ContextTurn } from './chat-context';`；`loadHomeSummary` 从 `@crosscheck/tui` 导入（与既有 `ReviewSession` 同一导入语句）；`ChatMessage` 类型继续从 `@crosscheck/tui` 导入（一次性导出仍用）。

② `createPersistence`（第 78–107 行）——chat 操作读取四项统计并存入 begin 记录：

```ts
async begin(operation, text, signal, warn) {
  if (state.readonly) throw new Error('当前会话只读，请使用 /usage、/sessions、/resume、/clear 或 /exit');
  const { currentId, revision = 0 } = state;
  const snapshot = await loadUserModelConfigSnapshot(deps.userConfigHome);
  if (operation === 'chat') chatConfigs.set(signal, snapshot);
  const normalize = createSessionTextNormalizer(snapshot.apiKeys);
  const input = normalize(text);
  signal.throwIfAborted();
  // 每轮读取四项统计作为程序快照；读取失败即本轮不开始（begin 尚未落盘）。
  let homeSnapshot: string | undefined;
  if (operation === 'chat') {
    const artifacts = new ArtifactStore(state.project);
    const summary = await loadHomeSummary({ artifacts, approvals: await Approvals.load(artifacts) });
    signal.throwIfAborted();
    homeSnapshot = JSON.stringify(summary);
  }
  const normalizeError = /* 原样保留 */;
  const normalizeStoreError = /* 原样保留 */;
  const started = await store.append(currentId, revision,
    { kind: 'begin', operation, input, ...(homeSnapshot === undefined ? {} : { snapshot: homeSnapshot }) }, warn)
    .catch(error => { throw new Error(normalizeStoreError(error)); });
  state.revision = started.revision;
  if (operation === 'chat') state.lastChatBegin = started.revision;
  return { input, ...(homeSnapshot === undefined ? {} : { snapshot: homeSnapshot }), normalize, normalizeError, normalizeStoreError, finish: /* 原样保留 */ };
}
```

③ `generateChatReply`（第 262 行起）重构签名与请求构建（压缩在 Task 3 接线，本任务先留估算守卫的最小形态）：

```ts
type SessionChatContext = { summary?: string; turns: ContextTurn[] };

async function generateChatReply(
  project: string, context: SessionChatContext, text: string, snapshot: string | undefined,
  deps: CommandDependencies, signal: AbortSignal, normalizeInHost: boolean,
  configSnapshot?: UserModelConfig,
  commitCompaction?: (coversTo: number, summary: string) => Promise<SessionChatContext>,
): Promise<string> {
  const artifacts = new ArtifactStore(project);
  reportProgress('读取模型配置');
  const modelContext = await loadModelContext(artifacts, deps, configSnapshot);
  const { config, redactor } = modelContext;
  signal.throwIfAborted();
  // 不再在系统提示注入项目摘要；四项统计已随 begin 快照持久化并附着在用户消息上。
  const secretHit = [...context.turns.map(turn => turn.content), ...(context.summary ? [context.summary] : []), text]
    .some(content => redactor.containsKnownSecret(content));
  if (normalizeInHost && secretHit) {
    throw new Error('聊天历史命中当前配置密钥，未调用模型。原历史未修改；请使用 /clear 开始新会话。');
  }
  // 请求消息：固定系统指令 + 摘要前置 + 完整有效上下文 + 本轮输入附快照；不再有 20 条切片。
  const messages = buildChatMessages(context.summary, context.turns, text, snapshot);
  // …（requestFetch、modelDeps、observer、scope 原样保留，第 279–304 行不动）…
  const result = await callWithFallback(models, async (model, ref) => {
    // …原样保留，generateText 调用改为：
    response = await generateText({ model: atGenerateBoundary(model, () => { started = true; }, usage => { receipt = usage; }),
      maxRetries: 0, system: FIXED_CHAT_SYSTEM, messages, abortSignal: signal });
  }, /* 原样保留 */);
  // …（错误处理、日志、flush 原样保留）…
}
```

同时删除原第 269–270 行的 `loadHomeSummary` 调用与 `summary` 变量、原第 271 行的 `history.slice(-20)`、原第 276–278 行的 `recent`/`messages` 拼装。注意原系统提示字符串（第 312 行含 `项目摘要：${JSON.stringify(summary)}`）整体删除。

④ 一次性导出 `chatReply`（第 258 行）适配：

```ts
export function chatReply(project: string, history: ChatMessage[], text: string, deps: CommandDependencies, signal: AbortSignal): Promise<string> {
  // 一次性调用没有会话持久化：无快照、无压缩，仅发送调用方给定的历史。
  return generateChatReply(project, { turns: history.map((message, index) => ({ ...message, begin: -1 - index })) }, text, undefined, deps, signal, false);
}
```

⑤ 会话内 `chatReply` 回调（`sessionCommand`，第 375–392 行）：

```ts
chatReply: async (text, snapshot, operationSignal, onProgress, registerSettle) => {
  const id = state.currentId;
  let missing = false;
  const chatDeps = withSessionUsageContext(deps, id, line => {
    missing = true;
    if (onProgress) onProgress(line, 'warning');
    else console.warn(line);
  });
  const scope = registerSettle ? createUsageObservationScope() : undefined;
  const markMissing = async () => { if (missing) await usage.markMissing(state.project, id); };
  if (scope) registerSettle?.(async () => { await scope.flush(); await markMissing(); });
  const configSnapshot = chatConfigs.get(operationSignal);
  chatConfigs.delete(operationSignal);
  try {
    if (configSnapshot && 'error' in configSnapshot) throw configSnapshot.error;
    return await withProgress(onProgress, () => generateChatReply(state.project, state.context, text, snapshot,
      { ...chatDeps, usageObservationScope: scope }, operationSignal, true, configSnapshot?.config, commitCompaction));
  } finally { if (!scope) await markMissing(); }
},
```

⑥ `sessionCommand` 顶部（第 349–352 行）初始化上下文并新增 commitChat/commitCompaction：

```ts
const state: SessionState = { currentId: randomUUID(), project: await realpath(args.project), revision: 0, context: { turns: [] } };
```

```ts
// TUI 在业务结果提交成功后调用；消息对带快照块进入宿主有效上下文。
const commitChat = (input: string, snapshot: string | undefined, reply: string) => {
  const begin = state.lastChatBegin;
  if (begin === undefined) return;
  state.context = { ...state.context, turns: [...state.context.turns,
    { role: 'user', content: wrapSnapshot(input, snapshot), begin },
    { role: 'assistant', content: reply, begin }] };
};
// 压缩记录独占提交后切换有效上下文；提交点即生效点，记录失败时上下文保持不变。
const commitCompaction = async (coversTo: number, summary: string): Promise<SessionChatContext> => {
  const ended = await store.append(state.currentId, state.revision ?? 0, { kind: 'compact', coversTo, summary }, line => console.warn(line));
  state.revision = ended.revision;
  state.context = { summary, turns: state.context.turns.filter(turn => turn.begin > coversTo) };
  return state.context;
};
```

`runSession({...})` 调用中传入 `commitChat`；`resetSession`（第 360 行）改为：

```ts
resetSession: () => { Object.assign(state, { currentId: randomUUID(), revision: 0, readonly: false, context: { turns: [] }, lastChatBegin: undefined }); },
```

⑦ `createDispatcher` 的 resume 分支（第 152–160 行）——`activate` 改为从 `effective` 恢复宿主上下文，返回值去掉 `history`：

```ts
return { kind: 'resume', messages: restoredMessages(snapshot), activate: () => {
  Object.assign(session, { currentId: snapshot.id, revision: snapshot.revision, readonly: snapshot.readonly,
    context: { summary: snapshot.effective.summary ?? undefined, turns: snapshot.effective.turns }, lastChatBegin: undefined });
} };
```

⑧ 第 37 行 `createSlashDispatcher` 测试字面量与第 33 行同处（`packages/cli/test/session.test.ts:33`）补 `context: { turns: [] }`。

- [ ] **Step 4: 实现 TUI 侧收缩（session.tsx）**

① `RunSessionOptions`（第 37–51 行）：

```ts
runSlashCommand: /* 原样 */;
resolveReview: /* 原样 */;
/** 发送聊天请求；snapshot 为宿主在 begin 阶段读取的四项统计 JSON，透传即可。 */
chatReply: (text: string, snapshot: string | undefined, signal: AbortSignal, onProgress?: SessionProgress, registerSettle?: RegisterSessionSettle) => Promise<string>;
/** 业务结果提交成功后由宿主登记本轮消息对；snapshot 原样透传。 */
commitChat?: (input: string, snapshot: string | undefined, reply: string) => void;
resetSession: () => void;
```

② 删除 `history` ref（第 74 行）；`SlashCommandResult`（第 16 行）的 resume 变体改为 `{ kind: 'resume'; messages: ChatMessage[]; activate: () => void }`。

③ `finalize`（第 202–204 行）替换：

```ts
if (committed && outcome?.reply !== undefined) {
  options.commitChat?.(saved?.input ?? text, saved?.snapshot, outcome.reply);
}
```

④ resume 分支（第 242–245 行）：

```ts
if (result.kind === 'resume') {
  result.activate();
  setMessages(result.messages);
} else { /* clear 分支原样 */ }
```

⑤ 聊天调用（第 309 行）：

```ts
const raw = await options.chatReply(saved?.input ?? text, saved?.snapshot, controller.signal, progress, registerSettle);
```

⑥ `ChatMessage` 类型（第 9 行）保留（resume messages 与一次性导出仍用）。

- [ ] **Step 5: 更新 TUI 测试（session.test.tsx）**

按以下清单逐处修改（行号为当前版本，执行时以内容定位）：

- 第 359 行 `vi.fn(async (_history: unknown, _text: string) => ...)` → `vi.fn(async (_text: string, _snapshot: string | undefined) => ...)`；第 369 行断言改为 `expect(chatReply.mock.calls[0]?.[0]).toBe('用户输入')`（第一个参数现在是文本）。
- 第 1522 行同理 → `vi.fn(async (_text: string, _snapshot: string | undefined) => '回答')`；第 1534–1535 行断言 `mock.calls[0]?.[0]` 现在是文本（原来断言空数组历史），改为 `expect(chatReply.mock.calls[0]?.[0]).toBeTypeOf('string')` 或按该测试实际语义改为断言两次调用参数一致。
- 第 790、1099 行 `store.load(...)?.history` → `?.effective.turns`（空会话断言 `toEqual([])`）。
- 第 900–920 行模型上下文重建断言：`original!.history` → `original!.effective.turns`；第 902 行 `history[0]!.content` 现在含快照块，若该测试断言请求重建一致，改为断言 `prompt.at(-1)` 的文本内容等于 `effective.turns[0]!.content`（第 920 行同）。若夹具项目使 HomeSummary 读取失败（如临时目录无画像），快照为 undefined，消息内容与原始输入一致，断言不变。
- 所有 `resume` 结果构造（返回 `{ kind: 'resume', messages, history, activate }` 的 mock）删除 `history` 字段。

- [ ] **Step 6: 运行验证绿灯 + 回归**

Run: `pnpm vitest run packages/cli/test/session.test.ts packages/cli/test/session-store.test.ts packages/tui/test/session.test.tsx packages/tui/test/session-restart.test.tsx && pnpm typecheck`
Expected: PASS；typecheck 全仓通过。

- [ ] **Step 7: 提交**

```bash
git add packages/cli/src/session.ts packages/tui/src/session.tsx packages/cli/test/session.test.ts packages/tui/test/session.test.tsx
git commit -m "feat(cli,tui): 聊天上下文移除 20 条上限，四项统计快照附着用户消息并持久化，系统提示固定化

Co-Authored-By: Claude Code <noreply@anthropic.com>"
```

---

### Task 3: 80% 触发、压缩执行与用量记账

**Files:**
- Modify: `packages/models/src/output-limit.ts`（导出 `SAFETY_MARGIN`）
- Create: `packages/cli/src/chat-compaction.ts`
- Create: `packages/cli/test/chat-compaction.test.ts`
- Modify: `packages/cli/src/session.ts`（接线）
- Modify: `packages/cli/test/session.test.ts`

**Interfaces:**
- Consumes: Task 1/2 的 `ContextTurn`、`buildChatMessages`、`estimateChatInput`、`FIXED_CHAT_SYSTEM`、`commitCompaction`；`@crosscheck/models` 的 `estimateTokens`、`outputTokenLimitForEstimate`、`callWithFallback`、`atGenerateBoundary`、`parseModelRef`。
- Produces:
  - `packages/models/src/output-limit.ts`：`export const SAFETY_MARGIN = 1_024;`
  - `packages/cli/src/chat-compaction.ts`：`export const COMPACTION_THRESHOLD = 0.8`；`export const KEEP_RECENT_PAIRS = 4`；`export function needsCompaction(estimate: number, contextWindow: number): boolean`；`export function buildCompactionPrompt(previous: string | undefined, turns: readonly ContextTurn[]): string`；`export async function compactContext(options: { summary?: string; turns: readonly ContextTurn[]; window: number; summarize: (prompt: string, signal: AbortSignal) => Promise<string>; signal: AbortSignal }): Promise<{ summary: string; coversTo: number }>`。
  - `generateChatReply` 的 `commitCompaction` 参数从此真实生效（Task 2 已接好通道）。

- [ ] **Step 1: 导出 SAFETY_MARGIN（models 包）**

`packages/models/src/output-limit.ts:7` 改为：

```ts
/** 估算误差与协议开销的预留；压缩分段预算复用同一口径。 */
export const SAFETY_MARGIN = 1_024;
```

Run: `pnpm vitest run packages/models/test && pnpm typecheck` — Expected: PASS（纯导出，无行为变化）。

- [ ] **Step 2: 写压缩模块的失败测试**

新建 `packages/cli/test/chat-compaction.test.ts`：

```ts
import { expect, it } from 'vitest';
import { compactContext, buildCompactionPrompt, COMPACTION_THRESHOLD, KEEP_RECENT_PAIRS, needsCompaction } from '../src/chat-compaction';
import { wrapSnapshot, type ContextTurn } from '../src/chat-context';

const turn = (index: number): ContextTurn[] => [
  { role: 'user', content: wrapSnapshot(`问题${index}`, `{"i":${index}}`), begin: index * 2 + 1 },
  { role: 'assistant', content: `回答${index}`, begin: index * 2 + 1 },
];
const turns = (count: number): ContextTurn[] => Array.from({ length: count }, (_, i) => turn(i)).flat();

it('触发判定为估算达到窗口 80%（含边界）', () => {
  expect(needsCompaction(80, 100)).toBe(false);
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
  expect(result.coversTo).toBe(1); // 第 0 对（begin=1）被覆盖，第 1 对开始保留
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
  // 每对约几百 token，窗口压到只够塞两对 → 分成多段
  const longTurns = turns(10).map(t => ({ ...t, content: `${t.content}${'长'.repeat(2000)}` }));
  const result = await compactContext({
    turns: longTurns, window: 8_000,
    summarize: async prompt => { called.push(prompt); return `段摘要${called.length}`; },
    signal: new AbortController().signal,
  });
  expect(called.length).toBeGreaterThan(1);
  expect(called[1]).toContain('段摘要1'); // 前段摘要滚动前传
  expect(result.summary).toBe(`段摘要${called.length}`);
  expect(result.coversTo).toBe(1);
});

it('近期轮次已占满时无法压缩，明确报错不静默截断', async () => {
  await expect(compactContext({
    turns: turns(KEEP_RECENT_PAIRS), window: 1_000_000,
    summarize: async () => '不应调用', signal: new AbortController().signal,
  })).rejects.toThrow('无法通过压缩腾出空间');
});

it('取消信号中断压缩', async () => {
  const controller = new AbortController();
  controller.abort();
  await expect(compactContext({
    turns: turns(KEEP_RECENT_PAIRS + 1), window: 1_000_000,
    summarize: async () => '不应调用', signal: controller.signal,
  })).rejects.toThrow();
});
```

- [ ] **Step 3: 运行验证红灯**

Run: `pnpm vitest run packages/cli/test/chat-compaction.test.ts`
Expected: FAIL（模块不存在）。

- [ ] **Step 4: 实现 chat-compaction.ts**

新建 `packages/cli/src/chat-compaction.ts`：

```ts
import { estimateTokens, outputTokenLimitForEstimate, SAFETY_MARGIN } from '@crosscheck/models';
import { type ContextTurn } from './chat-context';

/** 输入估算达到候选窗口该比例时触发压缩；80% 是触发线，不是拒绝线。 */
export const COMPACTION_THRESHOLD = 0.8;
/** 压缩时保留在有效上下文中的近期完整轮次对数（写死的简单规则，不做动态调节）。 */
export const KEEP_RECENT_PAIRS = 4;
/** 压缩请求的输出预留：摘要正文的上界。 */
export const COMPACTION_OUTPUT_RESERVE = 4_096;

/** 输入达到候选窗口 80% 时需要先压缩。 */
export function needsCompaction(estimate: number, contextWindow: number): boolean {
  return estimate >= contextWindow * COMPACTION_THRESHOLD;
}

/** 压缩提示词：固定模板，要求保留用户目标、决策与未解决事项，旧快照数字不当作当前状态。 */
export function buildCompactionPrompt(previous: string | undefined, turns: readonly ContextTurn[]): string {
  const transcript = turns.map(turn => `${turn.role === 'user' ? '用户' : '助手'}：${turn.content}`).join('\n');
  return [
    '请把以下项目测试助手的较早对话与前次摘要合成为一段更短的摘要。保留：用户目标、已做出的决策、未解决事项和继续对话所需的必要上下文；历史消息中的项目状态数字是当时快照，不代表当前状态。只输出摘要正文，不要附加说明。',
    '',
    '前次摘要：',
    previous ?? '（无）',
    '',
    '较早对话：',
    transcript,
  ].join('\n');
}

/**
 * 压缩有效上下文：保留最近 KEEP_RECENT_PAIRS 对完整轮次，较旧对话与前次摘要合成为新摘要。
 * 分段压缩：单段请求受窗口约束（预留输出与安全余量），前段摘要滚动前传。
 * 无法压缩（近期轮次已占满）时抛出不可重试错误，不静默截断。
 */
export async function compactContext(options: {
  summary?: string; turns: readonly ContextTurn[]; window: number;
  summarize: (prompt: string, signal: AbortSignal) => Promise<string>; signal: AbortSignal;
}): Promise<{ summary: string; coversTo: number }> {
  const { summary, turns, window, summarize, signal } = options;
  const old = turns.slice(0, Math.max(0, turns.length - KEEP_RECENT_PAIRS * 2));
  if (!old.length) {
    throw new Error('近期对话已占满上下文预算，无法通过压缩腾出空间；请 /clear 开始新会话，或调大模型引用的窗口（如 model[1M]）');
  }
  signal.throwIfAborted();
  const coversTo = old.at(-1)!.begin;
  // 分段预算：窗口减安全余量与摘要输出预留；分段大小按前次摘要（未知时按无摘要）保守估算。
  const budget = window - SAFETY_MARGIN - COMPACTION_OUTPUT_RESERVE;
  const chunks: ContextTurn[][] = [];
  let current: ContextTurn[] = [];
  let currentEstimate = 0;
  for (const turn of old) {
    const estimate = estimateTokens([turn.content]) + estimateTokens([buildCompactionPrompt(summary, [turn])]) - estimateTokens([]);
    if (current.length && currentEstimate + estimate > budget) {
      chunks.push(current);
      current = [];
      currentEstimate = 0;
    }
    current.push(turn);
    currentEstimate += estimate;
  }
  if (current.length) chunks.push(current);
  let running = summary;
  for (const chunk of chunks) {
    const prompt = buildCompactionPrompt(running, chunk);
    // 每段请求自身必须满足窗口：空间不足直接抛不可重试错误。
    outputTokenLimitForEstimate(window, estimateTokens([prompt]));
    running = await summarize(prompt, signal);
    signal.throwIfAborted();
  }
  return { summary: running!, coversTo };
}
```

- [ ] **Step 5: 运行验证绿灯**

Run: `pnpm vitest run packages/cli/test/chat-compaction.test.ts`
Expected: PASS。

- [ ] **Step 6: 写接线层的失败测试（session.test.ts）**

在 `packages/cli/test/session.test.ts` 追加：

```ts
it('输入达到候选窗口 80% 时先压缩再发送，压缩调用按 compact 用途记账', async () => {
  const { root } = await createProject();
  const sessionId = randomUUID();
  // 夹具项目四项统计很短；把窗口压小，使"固定系统指令+摘要+少量消息"就越过 80%。
  await writeFile(path.join(root, 'user', '.crosscheck', 'config.yaml'), JSON.stringify({
    models: { extractor: 'mock:x', planner: 'mock:m[4k]', executor: 'mock:e', reviewer: 'mock:r' },
    providers: { mock: { type: 'openai', baseURL: 'https://example.invalid/v1', apiKey: 'fixture-key' } },
  }));
  const compactor = scriptedModel([{ text: '压缩后的摘要' }]);
  const chat = scriptedModel([{ text: '压缩后回答' }]);
  const model = scriptedModel([{ text: '直接回答' }]); // 未触发时使用
  const factories = { openai: ({ modelId }: { modelId: string }) => modelId === 'm' ? (compactor.doGenerateCalls.length ? chat : compactor) : model };
  const history = Array.from({ length: 12 }, (_, i) => ({ role: (i % 2 === 0 ? 'user' : 'assistant') as 'user' | 'assistant', content: `消息${i}${'长'.repeat(400)}` }));
  const reply = await chatReply(root, history, '最新问题', { usageContext: { sessionId, warn: () => {} }, modelOptions: { env: {}, factories } }, new AbortController().signal);
  expect(reply).toBe('压缩后回答');
  // 压缩调用先于聊天调用；压缩提示词包含较旧消息，不含最近 4 对。
  expect(compactor.doGenerateCalls.length).toBeGreaterThan(0);
  const compactPrompt = JSON.stringify(compactor.doGenerateCalls[0]!.prompt);
  expect(compactPrompt).toContain('消息0');
  expect(compactPrompt).not.toContain('消息9'); // 最近 4 对（消息 4–11）保留
  expect(chat.doGenerateCalls[0]!.prompt[0]).toMatchObject({ role: 'system', content: expect.stringContaining('压缩后的摘要') });
  // 用量：压缩事件 purpose 'compact'，聊天事件 purpose 'request'
  const events = await usageEvents(root);
  expect(events.find(event => event.purpose === 'compact')).toMatchObject({ command: 'chat', role: 'planner', configuredRef: 'mock:m[4k]' });
});

it('压缩失败时原请求满足硬性上限则照发，上下文不变', async () => {
  const { root } = await createProject();
  await writeFile(path.join(root, 'user', '.crosscheck', 'config.yaml'), JSON.stringify({
    models: { extractor: 'mock:x', planner: 'mock:m[4k]', executor: 'mock:e', reviewer: 'mock:r' },
    providers: { mock: { type: 'openai', baseURL: 'https://example.invalid/v1', apiKey: 'fixture-key' } },
  }));
  const failedCompactor = scriptedModel([{ error: new Error('压缩模型故障') }]);
  const chat = scriptedModel([{ text: '原样回答' }]);
  const factories = { openai: ({ modelId }: { modelId: string }) => modelId === 'm' ? failedCompactor : chat };
  const history = Array.from({ length: 12 }, (_, i) => ({ role: (i % 2 === 0 ? 'user' : 'assistant') as 'user' | 'assistant', content: `消息${i}` }));
  // 原请求很短（满足硬性上限），压缩失败不阻断发送
  await expect(chatReply(root, history, '最新问题', { modelOptions: { env: {}, factories } }, new AbortController().signal)).rejects.toThrow();
  // 注意：一次性路径无 commitCompaction，压缩通道整体关闭；此测试改为通过 store + 交互回调验证，
  // 若一次性路径压缩被禁用，则断言 chat 收到完整历史：
});

it('单条输入本身超窗口时不触发压缩，明确报错', async () => {
  const { root } = await createProject();
  await writeFile(path.join(root, 'user', '.crosscheck', 'config.yaml'), JSON.stringify({
    models: { extractor: 'mock:x', planner: 'mock:m[4k]', executor: 'mock:e', reviewer: 'mock:r' },
    providers: { mock: { type: 'openai', baseURL: 'https://example.invalid/v1', apiKey: 'fixture-key' } } }));
  const model = scriptedModel([{ text: '不应调用' }]);
  const huge = '长'.repeat(20_000); // 单条 ~20000 token > 4k 窗口硬性上限
  await expect(chatReply(root, [], huge, { modelOptions: { env: {}, factories: { openai: () => model } } }, new AbortController().signal))
    .rejects.toThrow(/超出上下文窗口/);
  expect(model.doGenerateCalls).toHaveLength(0);
});
```

实现注意：上述第二个测试按注释修正断言——一次性 `chatReply` 没有 `commitCompaction`，压缩通道关闭，因此该测试的正确形态是"一次性路径不压缩，历史原样进入请求"：

```ts
it('一次性调用不压缩：历史原样进入请求', async () => {
  const { root } = await createProject();
  const chat = scriptedModel([{ text: '原样回答' }]);
  const history = Array.from({ length: 12 }, (_, i) => ({ role: (i % 2 === 0 ? 'user' : 'assistant') as 'user' | 'assistant', content: `消息${i}` }));
  await chatReply(root, history, '最新问题', { modelOptions: { env: {}, factories: { openai: () => chat } } }, new AbortController().signal);
  expect(chat.doGenerateCalls[0]!.prompt).toHaveLength(13);
});
```

- [ ] **Step 7: 运行验证红灯**

Run: `pnpm vitest run packages/cli/test/session.test.ts`
Expected: FAIL（无压缩行为、无 compact 用量事件、超窗口请求仍发出）。

- [ ] **Step 8: 在 generateChatReply 接线压缩**

`packages/cli/src/session.ts` 修改点：

① 顶部导入：`import { compactContext, needsCompaction } from './chat-compaction';`、`import { outputTokenLimitForEstimate } from '@crosscheck/models';`（并入既有 models 导入语句）、`import { parseModelRef } from '@crosscheck/models';`。

② `generateChatReply` 内（Task 2 的 `messages` 构建之后、`callWithFallback` 之前）插入压缩步骤：

```ts
// 压缩仅在有持久化通道时启用（一次性调用上下文不会增长，无需压缩）。
let working = context;
if (commitCompaction) {
  const primaryWindow = parseModelRef(models[0]!.ref).contextWindow;
  let estimate = estimateChatInput(FIXED_CHAT_SYSTEM, messages);
  if (needsCompaction(estimate, primaryWindow)) {
    try {
      working = await callWithFallback(models, async (candidate, ref) => compactContext({
        summary: context.summary, turns: context.turns, window: parseModelRef(ref).contextWindow,
        summarize: (prompt, compactSignal) => summarizeWith(candidate, prompt, compactSignal, { ref, config, observer, scope, redactor, signal }),
        signal,
      }), { ...deps.resilience, signal, ...(normalizeInHost && { sleep: async (ms, retrySignal) => { await (deps.resilience?.sleep ?? waitForRetry)(ms, retrySignal); retrySignal?.throwIfAborted(); } }) });
      // 独占提交压缩记录并切换宿主上下文；失败即无压缩（调用方抛版本冲突）。
      working = await commitCompaction(working.coversTo, working.summary);
      reportProgress('上下文已压缩，重建请求');
    } catch (error) {
      // 取消必须原样传播；其他压缩失败不改上下文，仅提示后按原上下文继续（聊天调用自身的窗口守卫兜底）。
      if (isSessionCancellation(signal, error)) throw error;
      reportProgress('上下文压缩失败，按原上下文发送', );
      console.warn('上下文压缩失败，将按原上下文继续');
    }
    messages = buildChatMessages(working.summary, working.turns, text, snapshot);
  }
}
```

（`messages` 声明改为 `let messages = ...`；`reportProgress('上下文压缩失败…')` 一行只保留 console.warn 或统一为一种进度方式，按函数内既有 `reportProgress`/console.warn 风格取其一。）

③ 同文件新增 `summarizeWith` 辅助（放在 `generateChatReply` 之前），镜像聊天的记账模式：

```ts
/** 单次压缩模型调用：与聊天请求相同的边界记账，用途标记 compact。 */
async function summarizeWith(
  candidate: { model: ReturnType<typeof resolveModels>[number]['model'] },
  prompt: string, compactSignal: AbortSignal,
  ctx: { ref: string; observer: ReturnType<typeof createCommandUsageObserver>; scope: ReturnType<typeof createUsageObservationScope>; signal: AbortSignal },
): Promise<string> {
  let started = false;
  let receipt: TokenUsage | null = null;
  try {
    const response = await generateText({
      model: atGenerateBoundary(candidate.model, () => { started = true; }, usage => { receipt = usage; }),
      maxRetries: 0, system: buildCompactionSystem(), // 见下；压缩请求固定指令内嵌在 prompt 里，system 可为空
      messages: [{ role: 'user', content: prompt }], abortSignal: compactSignal,
      maxOutputTokens: outputTokenLimitForEstimate(parseModelRef(ctx.ref).contextWindow, estimateTokens([prompt])),
    });
    if (started) ctx.scope.enqueue(ctx.observer, { ref: ctx.ref, purpose: 'compact', status: 'success', usage: receipt });
    return response.text;
  } catch (error) {
    if (started) ctx.scope.enqueue(ctx.observer, { ref: ctx.ref, purpose: 'compact', status: isSessionCancellation(ctx.signal, error) ? 'cancelled' : 'error', usage: receipt });
    throw error;
  }
}
```

`buildCompactionSystem` 不需要——压缩指令已在 prompt 中，`generateText` 的 `system` 参数省略即可（删除该行）。`generateText` 的 messages 类型若不接受 `{ role: 'user', content: string }` 简写，用与聊天调用一致的 `ModelMessage`/`CoreMessage` 形态（参照第 309 行现有 `messages` 的传入方式——`ChatContextMessage` 结构与之兼容）。

④ 聊天调用的每候选窗口守卫——`callWithFallback` 的聊天回调内，`generateText` 增加 `maxOutputTokens`：

```ts
const maxOutputTokens = outputTokenLimitForEstimate(parseModelRef(ref).contextWindow, estimateChatInput(FIXED_CHAT_SYSTEM, messages));
response = await generateText({ model: atGenerateBoundary(model, () => { started = true; }, usage => { receipt = usage; }),
  maxRetries: 0, system: FIXED_CHAT_SYSTEM, messages, abortSignal: signal, maxOutputTokens });
```

（`outputTokenLimitForEstimate` 抛出的 `APICallError` 带 `isRetryable: false`，`callWithFallback` 不会对小窗口备用模型重试——满足"不能将超长请求直接发给小窗口候选"。）

- [ ] **Step 9: 运行验证绿灯 + 回归**

Run: `pnpm vitest run packages/cli/test && pnpm vitest run packages/models/test && pnpm typecheck`
Expected: PASS。若 Task 2 的既有测试因 `maxOutputTokens` 影响回执断言（Mock 模型忽略该参数，一般无影响），按实际输出微调。

- [ ] **Step 10: 提交**

```bash
git add packages/models/src/output-limit.ts packages/cli/src/chat-compaction.ts packages/cli/test/chat-compaction.test.ts packages/cli/src/session.ts packages/cli/test/session.test.ts
git commit -m "feat(cli,models): 聊天输入达候选窗口 80% 触发上下文压缩，摘要合成与分段压缩按 compact 记账

Co-Authored-By: Claude Code <noreply@anthropic.com>"
```

---

### Task 4: 文档与整体验收

**Files:**
- Modify: `README.md`（第 41–45 行"会话历史"与脱敏段落）
- Modify: `packages/cli/README.md`（对应交互会话段落，如有）

**Interfaces:** 无代码接口；文档措辞遵循现有风格（精确、限界式描述，不夸大保证）。

- [ ] **Step 1: 更新 README.md**

在"会话历史"段（第 41 行）追加/改写以下要点（与现有句式一致，合并进该段而非另起空段）：

- 聊天上下文没有固定条数上限；每轮把程序读取的项目状态快照（待确认画像/条款/用例数量与运行次数）附着在该轮用户消息上并持久化，历史轮次的快照保持原样、不代表当前状态。
- 请求输入估算达到候选模型窗口 80% 时，自动保留最近几轮完整对话、把更早内容与前次摘要合成压缩摘要；历史过长时分段压缩。压缩成功后才切换后续请求使用的上下文；压缩失败或取消不改变已有上下文，若原请求仍能容纳则照常发送。
- 恢复会话只重放已保存记录，不重新压缩、不调用模型；压缩后旧版程序读取该会话会判记录无效并标记只读。
- 单条输入本身超出窗口时不压缩，直接报错并提示可用 `model[size]` 调大窗口。

在脱敏段（第 45 行附近）补充：压缩摘要由已脱敏的聊天文本合成，发送前同样检查当前配置密钥。

- [ ] **Step 2: 更新 packages/cli/README.md**

与主 README 对应的交互会话说明做同样补充（该文件如无对应段落则以主 README 为准，不新增重复章节）。

- [ ] **Step 3: 全量验收**

Run: `pnpm exec vitest run --maxWorkers=2 && pnpm typecheck && pnpm build && git diff --check`
Expected: 全部通过；如实报告跳过项与未验证真实 provider（压缩行为均以 scripted-model 验证，未做真实网络验证）。

- [ ] **Step 4: 提交**

```bash
git add README.md packages/cli/README.md
git commit -m "docs: 会话上下文无固定上限、快照附着与 80% 自动压缩的行为说明

Co-Authored-By: Claude Code <noreply@anthropic.com>"
```

---

## Self-Review 结论（已执行）

1. **Spec 覆盖**：32–40 行逐条落位——快照注入与持久化（Task 1/2）、固定系统指令（Task 1/2）、80% 触发与硬性上限（Task 3）、摘要合成与保留近期轮次（Task 3）、分段压缩（Task 3）、压缩后重算与不无限重试（Task 3 单次尝试 + 聊调用窗口守卫）、备用模型按自身窗口重查（Task 3 每候选 `outputTokenLimitForEstimate`）、压缩记账（Task 3 `purpose: 'compact'`，账本第 17 行已预留）、恢复不重压缩（Task 1 重放即恢复）、缓存用量按实际回执（现有 receipt 机制原样覆盖压缩调用）。第 13 行"移除固定限制"在 Task 2。
2. **占位符**：Task 1 Step 5 的 `createFixture` 明确要求按文件既有夹具模式接线，不是留白；Task 3 Step 6 第二个测试已给出修正形态。
3. **类型一致性**：`ContextTurn.begin`、`effective.turns`、`commitCompaction(coversTo, summary) => SessionChatContext`、`chatReply(text, snapshot, signal, …)`、`commitChat(input, snapshot, reply)` 在各任务间一致；`models[0]!.ref` 与 `parseModelRef(ref).contextWindow` 与 `resolve.ts:43` 返回结构一致。
