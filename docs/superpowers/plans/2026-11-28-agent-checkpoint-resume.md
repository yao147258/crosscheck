# Agent 循环断点续跑（检查点回放）实现计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** init/profile/reqs/plan 的顶层 agent 循环中断后，重跑时从持久化检查点回放对话轨迹继续执行，不再从头开始。

**Architecture:** runAgent 增加可选 checkpoint 钩子（blocked 时保存、done 时清除，agent 包不做 IO）；宿主用 CheckpointStore（基于 ArtifactStore）把轨迹写进 `.crosscheck/checkpoints/<id>.json`，重跑时按指纹（文件内容哈希/config/模型引用/prompt 哈希）严格校验后回放 messages 并预扣预算。

**Tech Stack:** TypeScript / vitest / zod 4 / @ai-sdk v7（ModelMessage）。仓库约定：紧凑单行风格、中文日志与注释、TDD。

**Spec:** `docs/superpowers/specs/2026-11-28-agent-checkpoint-resume-design.md`

## Global Constraints

- agent 包不做任何 IO：checkpoint 钩子由宿主注入；save/clear 的异常由宿主实现内部消化，不向循环传播
- 只有 `blocked('model-error' | 'interrupted' | 'budget')` 保存检查点；`reported` / `invalid-output` 不保存
- 子代理（spawnSubAgent）不继承 checkpoint，不检查点
- 预算恢复：steps/tokens 预扣、时长重新起算（`BudgetTracker.resume`）
- 指纹任一项变化即清除检查点并从头开始，日志说明变化的项
- 检查点文件路径：`.crosscheck/checkpoints/<checkpointId>.json`，经 ArtifactStore 的路径安全检查
- 所有测试命令在仓库根目录运行：`pnpm vitest run <文件>`；类型检查 `pnpm typecheck`
- 提交信息用 conventional commits 中文描述（如 `feat(agent): ...`），结尾加 `Co-Authored-By: Claude Code <noreply@anthropic.com>`

---

### Task 1: BudgetTracker.resume

**Files:**
- Modify: `packages/core/src/budget/budget.ts`
- Test: `packages/core/test/budget.test.ts`（新建）

**Interfaces:**
- Produces: `BudgetTracker.resume(limits: BudgetLimits, snapshot: { steps: number; tokens: number }, now?: () => number, parent?: BudgetTracker): BudgetTracker` — 后续 Task 7/8/9/10 用它从检查点恢复预算

- [ ] **Step 1: 写失败测试**

新建 `packages/core/test/budget.test.ts`：

```ts
import { describe, expect, it } from 'vitest';
import { BudgetTracker } from '../src/index';

describe('BudgetTracker.resume', () => {
  it('预扣 steps/tokens，时长重新起算', () => {
    const tracker = BudgetTracker.resume({ steps: 10, tokens: 1000, minutes: 5 }, { steps: 4, tokens: 600 });
    expect(tracker.snapshot()).toMatchObject({ steps: 4, tokens: 600 });
    expect(tracker.remaining()).toMatchObject({ steps: 6, tokens: 400 });
    expect(tracker.remainingMs()).toBeLessThanOrEqual(5 * 60_000);
    expect(tracker.exhausted()).toBeNull();
  });

  it('预扣达到上限时立即耗尽', () => {
    const tracker = BudgetTracker.resume({ steps: 4, tokens: 100, minutes: 5 }, { steps: 4, tokens: 100 });
    expect(tracker.exhausted()).toMatch(/步数预算耗尽/);
    expect(tracker.overrun()).toMatch(/token 预算耗尽/);
  });
});
```

- [ ] **Step 2: 运行确认失败**

Run: `pnpm vitest run packages/core/test/budget.test.ts`
Expected: FAIL — `BudgetTracker.resume is not a function`

- [ ] **Step 3: 实现**

在 `packages/core/src/budget/budget.ts` 的 `snapshot()` 方法之前加入：

```ts
  /** 从检查点恢复：预扣已消耗的 steps/tokens；时长从现在重新起算（时间不可转移）。 */
  static resume(limits: BudgetLimits, snapshot: { steps: number; tokens: number }, now?: () => number, parent?: BudgetTracker): BudgetTracker {
    const tracker = new BudgetTracker(limits, now, parent);
    tracker.steps = Math.max(0, Math.floor(snapshot.steps));
    tracker.tokens = Math.max(0, Math.floor(snapshot.tokens));
    return tracker;
  }
```

> 注（Task 1 执行时确认的计划修正）：Step 1 的第二个测试要求 `overrun()` 在预扣恰好达上限时返回耗尽原因，因此本任务还需把 `overrun()` 的 token/时长检查从 `>` 改为 `>=`（与 `exhausted()` 的等值判定一致）。已随 Task 1 提交（e55a8b6）。
>
> 注（Task 11 收尾时再修正）：上述 `>=` 改动破坏了 runner 既有行为——`packages/runner/test/task9.test.ts`「共享token预算在executor合法finish恰好耗尽时不再review」要求恰好用完预算的合法 finish 仍被采信（`overrun()` 在 loop.ts 的轮末 `stop()` 中判定，`>=` 会把这类 finish 当作未执行丢弃）。Task 11 已把 `overrun()` 的 token 检查改回严格 `>`，预扣恰好达上限的立即耗尽改由 `exhausted()` 的等值判定承担（`budget.test.ts` 的 resume 测试同步修正）。

- [ ] **Step 4: 运行确认通过**

Run: `pnpm vitest run packages/core/test/budget.test.ts`
Expected: PASS (2 tests)

- [ ] **Step 5: 提交**

```bash
git add packages/core/src/budget/budget.ts packages/core/test/budget.test.ts
git commit -m "feat(core): BudgetTracker.resume 从检查点预扣预算"
```

---

### Task 2: CheckpointStore（含 ArtifactStore.remove）

**Files:**
- Create: `packages/core/src/store/checkpoint.ts`
- Modify: `packages/core/src/store/artifact-store.ts`（加 `remove`）
- Modify: `packages/core/src/index.ts`（导出）
- Test: `packages/core/test/checkpoint-store.test.ts`（新建）

**Interfaces:**
- Consumes: `ArtifactStore.readBytes/writeBytes`
- Produces:
  - `CheckpointFileSchema`（zod）与 `type CheckpointFile`
  - `class CheckpointStore { constructor(artifacts: ArtifactStore); save(record: CheckpointFile): Promise<void>; load(id: string): Promise<CheckpointFile | undefined>; clear(id: string): Promise<void> }` — load 对缺失/损坏返回 undefined
  - `ArtifactStore.remove(rel: string): Promise<void>` — ENOENT 视为已删除

- [ ] **Step 1: 写失败测试**

新建 `packages/core/test/checkpoint-store.test.ts`：

```ts
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ArtifactStore, CheckpointFileSchema, CheckpointStore } from '../src/index';

const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.map((root) => rm(root, { recursive: true, force: true }))); });

async function store(): Promise<CheckpointStore> {
  const root = await mkdtemp(path.join(os.tmpdir(), 'ckpt-store-')); roots.push(root);
  return new CheckpointStore(new ArtifactStore(root));
}

const record = () => ({
  version: 1 as const, time: '2026-11-28T00:00:00.000Z', checkpointId: 'notes-extract', stage: 'extract',
  fingerprint: { files: 'sha256:aaa', config: 'sha256:bbb' },
  failure: { reason: 'model-error', detail: '网络中断' },
  state: { steps: 2, budgetSnapshot: { steps: 2, tokens: 100, elapsedMs: 5000 }, messages: [{ role: 'user' as const, content: 'hi' }] },
});

describe('CheckpointStore', () => {
  it('save/load/clear 往返', async () => {
    const checkpoints = await store();
    await checkpoints.save(record());
    expect(await checkpoints.load('notes-extract')).toEqual(record());
    await checkpoints.clear('notes-extract');
    expect(await checkpoints.load('notes-extract')).toBeUndefined();
    expect(await checkpoints.load('不存在')).toBeUndefined();
  });

  it('损坏的检查点返回 undefined 不抛错', async () => {
    const checkpoints = await store();
    await checkpoints.save(record());
    const { writeFile } = await import('node:fs/promises');
    await writeFile(checkpoints['artifacts'].resolve('checkpoints/notes-extract.json'), '{ 损坏');
    expect(await checkpoints.load('notes-extract')).toBeUndefined();
  });

  it('schema 拒绝非法记录与非法角色', () => {
    expect(CheckpointFileSchema.safeParse({ ...record(), state: { ...record().state, steps: -1 } }).success).toBe(false);
    expect(CheckpointFileSchema.safeParse({ ...record(), state: { ...record().state, messages: [{ role: 'nope', content: 'x' }] } }).success).toBe(false);
    expect(CheckpointFileSchema.safeParse(record()).success).toBe(true);
  });
});
```

- [ ] **Step 2: 运行确认失败**

Run: `pnpm vitest run packages/core/test/checkpoint-store.test.ts`
Expected: FAIL — Cannot find `CheckpointStore`

- [ ] **Step 3: 实现 ArtifactStore.remove**

在 `packages/core/src/store/artifact-store.ts` 的 `writeBytes` 之后加入（`unlink` 已在文件头导入）：

```ts
  async remove(rel: string): Promise<void> {
    try { await unlink(await this.checked(rel, false)); }
    catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw this.error('删除', err);
    }
  }
```

- [ ] **Step 4: 实现 CheckpointStore**

新建 `packages/core/src/store/checkpoint.ts`：

```ts
import { z } from 'zod';
import type { ArtifactStore } from './artifact-store';

/** 检查点中的对话轨迹只校验角色与对象形状，content 交由宿主回放时由 SDK 解析。 */
export const CheckpointFileSchema = z.object({
  version: z.literal(1),
  time: z.string(),
  checkpointId: z.string().min(1),
  stage: z.string().min(1),
  fingerprint: z.record(z.string(), z.string()),
  failure: z.object({ reason: z.string(), detail: z.string() }),
  state: z.object({
    steps: z.number().int().nonnegative(),
    budgetSnapshot: z.object({ steps: z.number().nonnegative(), tokens: z.number().nonnegative(), elapsedMs: z.number().nonnegative() }),
    messages: z.array(z.looseObject({ role: z.enum(['system', 'user', 'assistant', 'tool']) })),
  }),
});
export type CheckpointFile = z.infer<typeof CheckpointFileSchema>;

/** 检查点存放在 .crosscheck/checkpoints/<checkpointId>.json，经 ArtifactStore 路径安全检查。 */
export class CheckpointStore {
  constructor(private readonly artifacts: ArtifactStore) {}

  async save(record: CheckpointFile): Promise<void> {
    await this.artifacts.writeJson(`checkpoints/${record.checkpointId}.json`, CheckpointFileSchema.parse(record));
  }

  /** 缺失或损坏一律视为无检查点（从头开始），不抛错。 */
  async load(id: string): Promise<CheckpointFile | undefined> {
    const bytes = await this.artifacts.readBytes(`checkpoints/${id}.json`);
    if (!bytes) return undefined;
    const parsed = CheckpointFileSchema.safeParse(JSON.parse(bytes.toString('utf8')));
    return parsed.success ? parsed.data : undefined;
  }

  async clear(id: string): Promise<void> { await this.artifacts.remove(`checkpoints/${id}.json`); }
}
```

在 `packages/core/src/index.ts` 中加入（与其他 store 导出并列）：

```ts
export * from './store/checkpoint';
```

- [ ] **Step 5: 运行确认通过**

Run: `pnpm vitest run packages/core/test/checkpoint-store.test.ts`
Expected: PASS (3 tests)

- [ ] **Step 6: 提交**

```bash
git add packages/core/src/store/checkpoint.ts packages/core/src/store/artifact-store.ts packages/core/src/index.ts packages/core/test/checkpoint-store.test.ts
git commit -m "feat(core): CheckpointStore 持久化 agent 检查点"
```

---

### Task 3: runAgent checkpoint 钩子与续跑消息

**Files:**
- Modify: `packages/agent/src/loop.ts`
- Test: `packages/agent/test/loop-checkpoint.test.ts`（新建）

**Interfaces:**
- Consumes: `BudgetTracker.snapshot()`（已有）
- Produces:
  - `RunAgentOptions.checkpoint?: RunAgentCheckpoint`
  - `interface AgentCheckpointEvent { reason: 'model-error' | 'interrupted' | 'budget'; detail: string; steps: number; budgetSnapshot: { steps: number; tokens: number; elapsedMs: number }; messages: ModelMessage[] }`
  - `interface RunAgentCheckpoint { save: (event: AgentCheckpointEvent) => Promise<void>; clear: () => Promise<void> }`
  - `checkpointResumeMessage(steps: number, detail: string): ModelMessage`
  - `export type { ModelMessage }`（供 discovery/requirements/planner/cli 引用）

- [ ] **Step 1: 写失败测试**

新建 `packages/agent/test/loop-checkpoint.test.ts`（工具与 options 构造沿用 `loop.test.ts` 的模式）：

```ts
import { z } from 'zod';
import { describe, expect, it, vi } from 'vitest';
import { BudgetTracker } from '@crosscheck/core';
import { checkpointResumeMessage, defineTool, runAgent, type AgentCheckpointEvent, type RunAgentOptions } from '../src/index';
import { scriptedModel, type ScriptStep } from '../src/testing/scripted-model';

const Output = z.object({ answer: z.string() });
const echo = defineTool({ name: 'echo', category: 'profile', description: '原样返回', input: z.object({ x: z.number() }), execute: async (input: { x: number }) => ({ echoed: input.x }) });

function opts(steps: ScriptStep[], over: Partial<RunAgentOptions<z.infer<typeof Output>>> = {}) {
  const model = scriptedModel(steps);
  return {
    model,
    options: {
      stage: 'execute', models: [{ ref: 'mock:primary', model }], system: '你是测试员',
      messages: [{ role: 'user' as const, content: '开始' }], tools: [echo], output: Output,
      budget: new BudgetTracker({ steps: 10, tokens: 1_000_000, minutes: 10 }),
      resilience: { retries: 0, sleep: async () => {} },
      ...over,
    } satisfies RunAgentOptions<z.infer<typeof Output>>,
  };
}

describe('runAgent 检查点钩子', () => {
  it('model-error 时保存轨迹与预算快照', async () => {
    const saved: AgentCheckpointEvent[] = [];
    const cleared: number[] = [];
    const { options } = opts([{ toolCalls: [{ name: 'echo', input: { x: 1 } }] }, { error: new Error('503') }], {
      checkpoint: { save: async (event) => saved.push(event), clear: async () => cleared.push(1) },
    });
    const result = await runAgent(options);
    expect(result.status).toBe('blocked');
    expect(saved).toHaveLength(1);
    expect(saved[0]).toMatchObject({ reason: 'model-error', detail: '503', steps: 1 });
    expect(saved[0]!.messages.some((m) => m.role === 'tool')).toBe(true);
    expect(saved[0]!.budgetSnapshot).toMatchObject({ steps: 1 });
    expect(cleared).toHaveLength(0);
  });

  it('done 时清除检查点；interrupted 同样保存', async () => {
    const saved: AgentCheckpointEvent[] = [];
    let cleared = 0;
    const finish = { toolCalls: [{ name: 'finish', input: { answer: 'ok' } }] };
    const { options } = opts([...finish, { error: new Error('取消') }] as ScriptStep[], {
      checkpoint: { save: async (event) => saved.push(event), clear: async () => { cleared++; } },
    });
    await runAgent(options);
    expect(saved).toHaveLength(0);
    expect(cleared).toBe(1);
  });

  it('reported 与 invalid-output 不保存', async () => {
    const saved: AgentCheckpointEvent[] = [];
    const blocked = { toolCalls: [{ name: 'report_blocked', input: { reason: '缺少权限' } }] };
    const { options } = opts([blocked], { checkpoint: { save: async (event) => saved.push(event), clear: async () => {} } });
    expect((await runAgent(options)).status).toBe('blocked');
    expect(saved).toHaveLength(0);
  });

  it('checkpointResumeMessage 生成续跑消息', () => {
    expect(checkpointResumeMessage(3, '网络中断')).toEqual({ role: 'user', content: '上次运行在第 3 轮因 网络中断 中断，从中断处继续；已有的工具结果仍适用，不必重复读取。' });
  });
});
```

- [ ] **Step 2: 运行确认失败**

Run: `pnpm vitest run packages/agent/test/loop-checkpoint.test.ts`
Expected: FAIL — `checkpoint` 不在 RunAgentOptions 类型中 / `checkpointResumeMessage` 未导出

- [ ] **Step 3: 实现 loop.ts 改动**

在 `packages/agent/src/loop.ts`：

3a. 类型定义（放在 `RunAgentOptions` 之前）：

```ts
export interface AgentCheckpointEvent {
  reason: 'model-error' | 'interrupted' | 'budget';
  detail: string;
  steps: number;
  budgetSnapshot: { steps: number; tokens: number; elapsedMs: number };
  messages: ModelMessage[];
}

/** blocked(model-error|interrupted|budget) 保存、done 清除；实现必须自行消化异常，不得向循环传播。 */
export interface RunAgentCheckpoint {
  save: (event: AgentCheckpointEvent) => Promise<void>;
  clear: () => Promise<void>;
}
```

3b. `RunAgentOptions` 增加（放在 `onSubAgentFinished` 之后）：

```ts
  /** 顶层循环检查点；子代理不继承。宿主实现自行消化异常。 */
  checkpoint?: RunAgentCheckpoint;
```

3c. 文件头部把 `ModelMessage` 类型再导出（import 行下方加）：

```ts
export type { ModelMessage };
```

3d. `blocked` 改为异步并在可续跑原因时保存（替换原 `const blocked = ...` 一行）：

```ts
  const blocked = async (reason: BlockReason, detail: string): Promise<AgentResult<O>> => {
    if (opts.checkpoint && (reason === 'model-error' || reason === 'interrupted' || reason === 'budget')) {
      await opts.checkpoint.save({ reason, detail, steps, budgetSnapshot: budget.snapshot(), messages });
    }
    return { status: 'blocked', reason, detail, ...info() };
  };
```

（调用处 `return blocked(...)` 均在 async 函数内返回 Promise，无需改动。）

3e. done 分支清除（替换 `if (finished) return { status: 'done', output: finished.value, ...info() };`）：

```ts
    if (finished) {
      if (opts.checkpoint) await opts.checkpoint.clear();
      return { status: 'done', output: finished.value, ...info() };
    }
```

3f. 续跑消息 helper（放在 `runAgent` 导出函数之后）：

```ts
/** 回放续跑时追加在存档轨迹末尾的用户消息。 */
export function checkpointResumeMessage(steps: number, detail: string): ModelMessage {
  return { role: 'user', content: `上次运行在第 ${steps} 轮因 ${detail} 中断，从中断处继续；已有的工具结果仍适用，不必重复读取。` };
}
```

- [ ] **Step 4: 运行确认通过 + 回归**

Run: `pnpm vitest run packages/agent/test`
Expected: 全部 PASS（含既有 loop/delegate/subagent 测试——确认子代理未继承 checkpoint 的行为不变）

- [ ] **Step 5: 提交**

```bash
git add packages/agent/src/loop.ts packages/agent/test/loop-checkpoint.test.ts
git commit -m "feat(agent): runAgent 检查点钩子与续跑消息"
```

---

### Task 4: 项目文件指纹

**Files:**
- Create: `packages/discovery/src/fingerprint.ts`
- Modify: `packages/discovery/src/index.ts`（导出）
- Test: `packages/discovery/test/fingerprint.test.ts`（新建）

**Interfaces:**
- Produces: `projectFileFingerprints(projectRoot: string, files: FileEntry[], signal?: AbortSignal): Promise<FileFingerprint[]>`，`interface FileFingerprint { path: string; bytes: number; hash: string }` — 后续宿主用 `contentHash(fingerprints)` 组装指纹

- [ ] **Step 1: 写失败测试**

新建 `packages/discovery/test/fingerprint.test.ts`：

```ts
import { mkdtemp, rm, writeFile, mkdir, symlink } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { contentHash } from '@crosscheck/core';
import { projectFileFingerprints } from '../src/index';

const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.map((root) => rm(root, { recursive: true, force: true }))); });

describe('projectFileFingerprints', () => {
  it('按路径排序输出内容哈希；文件内容变化则哈希变化', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'fp-')); roots.push(root);
    await writeFile(path.join(root, 'b.md'), 'B');
    await mkdir(path.join(root, 'sub'));
    await writeFile(path.join(root, 'sub', 'a.ts'), 'const a = 1;');
    const first = await projectFileFingerprints(root, [{ path: 'b.md', bytes: 1 }, { path: 'sub/a.ts', bytes: 13 }]);
    expect(first.map((f) => f.path)).toEqual(['b.md', 'sub/a.ts']);
    expect(first[0]).toMatchObject({ path: 'b.md', bytes: 1 });
    expect(first[0]!.hash).toMatch(/^[\da-f]{64}$/);
    await writeFile(path.join(root, 'b.md'), 'B2');
    const second = await projectFileFingerprints(root, [{ path: 'b.md', bytes: 2 }, { path: 'sub/a.ts', bytes: 13 }]);
    expect(contentHash(second)).not.toBe(contentHash(first));
  });

  it('符号链接与不可读文件跳过，不抛错', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'fp-')); roots.push(root);
    await writeFile(path.join(root, 'ok.md'), 'ok');
    try { await symlink(path.join(root, 'ok.md'), path.join(root, 'link.md')); } catch { /* Windows 无权限时忽略 */ }
    const list = await projectFileFingerprints(root, [{ path: 'ok.md', bytes: 2 }, { path: 'link.md', bytes: 2 }, { path: 'missing.md', bytes: 0 }]);
    expect(list.map((f) => f.path)).toEqual(['ok.md']);
  });
});
```

- [ ] **Step 2: 运行确认失败**

Run: `pnpm vitest run packages/discovery/test/fingerprint.test.ts`
Expected: FAIL — `projectFileFingerprints` 未导出

- [ ] **Step 3: 实现**

新建 `packages/discovery/src/fingerprint.ts`：

```ts
import { createHash } from 'node:crypto';
import { lstat, readFile, realpath } from 'node:fs/promises';
import path from 'node:path';
import { isSafeProjectPath } from './files';
import type { FileEntry } from './walk';

export interface FileFingerprint { path: string; bytes: number; hash: string }

/** 对登记文件逐个取内容 sha256，按路径排序保证稳定。 */
/** 不安全、符号链接或不可读的文件跳过：两次运行一致地跳过，不影响指纹比较。 */
export async function projectFileFingerprints(projectRoot: string, files: FileEntry[], signal?: AbortSignal): Promise<FileFingerprint[]> {
  const root = await realpath(projectRoot);
  const out: FileFingerprint[] = [];
  for (const file of [...files].sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0)) {
    signal?.throwIfAborted();
    if (!isSafeProjectPath(file.path)) continue;
    try {
      const abs = path.resolve(root, file.path.replaceAll('\\', '/'));
      const stat = await lstat(abs);
      if (stat.isSymbolicLink()) continue;
      const bytes = await readFile(abs);
      out.push({ path: file.path, bytes: bytes.byteLength, hash: createHash('sha256').update(bytes).digest('hex') });
    } catch { continue; }
  }
  return out;
}
```

在 `packages/discovery/src/index.ts` 加：

```ts
export * from './fingerprint';
```

- [ ] **Step 4: 运行确认通过**

Run: `pnpm vitest run packages/discovery/test/fingerprint.test.ts`
Expected: PASS (2 tests)

- [ ] **Step 5: 提交**

```bash
git add packages/discovery/src/fingerprint.ts packages/discovery/src/index.ts packages/discovery/test/fingerprint.test.ts
git commit -m "feat(discovery): 项目文件内容指纹"
```

---

### Task 5: discovery 三个包装透传检查点

**Files:**
- Modify: `packages/discovery/src/synthesize-notes.ts`
- Modify: `packages/discovery/src/explore-project.ts`
- Modify: `packages/discovery/src/synthesize-profile.ts`
- Test: `packages/discovery/test/checkpoint-forward.test.ts`（新建）

**Interfaces:**
- Consumes: Task 3 的 `RunAgentCheckpoint` / `ModelMessage`（从 `@crosscheck/agent` 导入）
- Produces:
  - `SynthesizeNotesOptions.resumeMessages?: ModelMessage[]; checkpoint?: RunAgentCheckpoint`
  - `ExploreProjectOptions.resumeMessages?: ModelMessage[]; checkpoint?: RunAgentCheckpoint`
  - `SynthesizeProfileOptions.checkpointForStep?: (files: ProfileFile[]) => Promise<{ resumeMessages?: ModelMessage[]; budget?: BudgetTracker; checkpoint: RunAgentCheckpoint } | undefined>` — `budget` 非空时该步骤用它代替 `options.budget()`（宿主在此构造 `BudgetTracker.resume`）

- [ ] **Step 1: 写失败测试**

新建 `packages/discovery/test/checkpoint-forward.test.ts`：

```ts
import { z } from 'zod';
import { describe, expect, it } from 'vitest';
import { BudgetTracker } from '@crosscheck/core';
import type { AgentCheckpointEvent, RunAgentCheckpoint } from '@crosscheck/agent';
import { exploreProject, synthesizeNotes, synthesizeProfile, PROFILE_FILES } from '../src/index';
import { scriptedModel } from '../../agent/src/testing/scripted-model';

const notesOutput = (markdown: string) => [{ toolCalls: [{ name: 'finish', input: { markdown } }] }];

const base = (model: ReturnType<typeof scriptedModel>) => ({
  projectRoot: '.', files: [], diagnostics: [],
  models: [{ ref: 'mock:m', model }], budget: () => new BudgetTracker({ steps: 10, tokens: 100_000, minutes: 5 }),
  resilience: { retries: 0, sleep: async () => {} },
});

describe('discovery 包装透传检查点', () => {
  it('synthesizeNotes：blocked 保存、resumeMessages 替换首条消息、done 清除', async () => {
    const events: AgentCheckpointEvent[] = [];
    const checkpoint: RunAgentCheckpoint = { save: async (e) => events.push(e), clear: async () => {} };
    const failing = scriptedModel([{ error: new Error('断网') }]);
    expect((await synthesizeNotes({ ...base(failing), checkpoint })).status).toBe('failed');
    expect(events).toHaveLength(1);
    expect(events[0]!.reason).toBe('model-error');

    const replay = scriptedModel(notesOutput('# 笔记'));
    const result = await synthesizeNotes({ ...base(replay), checkpoint, resumeMessages: [{ role: 'user', content: '续跑' }] });
    expect(result.status).toBe('done');
    const prompt = JSON.stringify(replay.doGenerateCalls[0]?.prompt);
    expect(prompt).toContain('续跑');
    expect(prompt).not.toContain('overview');
  });

  it('exploreProject：同样透传保存与回放', async () => {
    const events: AgentCheckpointEvent[] = [];
    const checkpoint: RunAgentCheckpoint = { save: async (e) => events.push(e), clear: async () => {} };
    const failing = scriptedModel([{ error: new Error('断网') }]);
    expect((await exploreProject({ ...base(failing), facts: [], checkpoint })).status).toBe('failed');
    expect(events).toHaveLength(1);
    const replay = scriptedModel([{ toolCalls: [{ name: 'finish', input: { findings: [] } }] }]);
    const result = await exploreProject({ ...base(replay), facts: [], checkpoint, resumeMessages: [{ role: 'user', content: '续跑' }] });
    expect(result.status).toBe('done');
    expect(JSON.stringify(replay.doGenerateCalls[0]?.prompt)).toContain('续跑');
  });

  it('synthesizeProfile：按步骤 files 请求检查点', async () => {
    const requested: string[][] = [];
    const outputs = Object.fromEntries(PROFILE_FILES.map((name) => [name, PROFILE_EMPTY[name]]));
    const stepOutput = (files: string[]) => [{ toolCalls: [{ name: 'finish', input: Object.fromEntries(files.map((f) => [f, outputs[f]])) }] }];
    // PROFILE_EMPTY：各画像文件的合法空值，见下方 Step 1 附注
    const model = scriptedModel([
      ...stepOutput(['environments.yaml']), ...stepOutput(['auth.yaml']),
      ...stepOutput(['api-catalog.yaml', 'pages.yaml']), ...stepOutput(['data-model.yaml', 'fixtures.yaml']),
      ...stepOutput(['guardrails.yaml']),
    ]);
    const result = await synthesizeProfile({
      facts: [], models: [{ ref: 'mock:m', model }], budget: () => new BudgetTracker({ steps: 50, tokens: 1_000_000, minutes: 10 }),
      resilience: { retries: 0, sleep: async () => {} },
      checkpointForStep: async (files) => { requested.push(files); return undefined; },
    });
    expect(result.steps.every((s) => s.status === 'generated')).toBe(true);
    expect(requested).toEqual([['environments.yaml'], ['auth.yaml'], ['api-catalog.yaml', 'pages.yaml'], ['data-model.yaml', 'fixtures.yaml'], ['guardrails.yaml']]);
  });
});
```

附注：`PROFILE_EMPTY` 需要各画像文件的合法空值。先查 `packages/core/src/schema/` 里 `PROFILE_SCHEMAS` 的定义，空值形如 `environments.yaml → { version: 1, environments: {} }`、`auth.yaml → { version: 1, actors: {} }`、`api-catalog.yaml → { version: 1, operations: {} }`、`pages.yaml → { version: 1, pages: {} }`、`data-model.yaml → { version: 1, queries: {} }`、`fixtures.yaml → { version: 1, fixtures: {} }`、`guardrails.yaml → { version: 1, allowedHosts: [] }`（以 schema 实际字段为准，测试里内联一个 `PROFILE_EMPTY` 常量）。

- [ ] **Step 2: 运行确认失败**

Run: `pnpm vitest run packages/discovery/test/checkpoint-forward.test.ts`
Expected: FAIL — 选项不存在 / 类型错误

- [ ] **Step 3: 实现 synthesize-notes.ts**

import 行加 `type ModelMessage, type RunAgentCheckpoint`（来自 `@crosscheck/agent`，Task 3 已导出）。`SynthesizeNotesOptions` 增加：

```ts
  /** 提供时替换内部构造的首条用户消息（检查点回放）。 */
  resumeMessages?: ModelMessage[];
  checkpoint?: RunAgentCheckpoint;
```

`runAgent` 调用中 `messages:` 改为：

```ts
    messages: options.resumeMessages ?? [{ role: 'user', content: JSON.stringify({
      overview: buildOverview(options.files, clean),
      ...(readme ? { readme } : {}),
      diagnostics: options.diagnostics.map((line) => clean(sanitize(line))),
      ...(options.previous === undefined ? {} : { previous: clean(sanitizeMultiline(options.previous)) }),
    }) }],
```

并在 runAgent 调用参数中加 `checkpoint: options.checkpoint,`。

- [ ] **Step 4: 实现 explore-project.ts**

同 Step 3：options 增加 `resumeMessages?: ModelMessage[]; checkpoint?: RunAgentCheckpoint;`；runAgent 调用 `messages: options.resumeMessages ?? [原构造]`、加 `checkpoint: options.checkpoint,`。

- [ ] **Step 5: 实现 synthesize-profile.ts**

`SynthesizeProfileOptions` 增加（`BudgetTracker` 已在 import 中）：

```ts
  /** 每个合成步骤的检查点；参数为该步骤待生成的画像文件名。budget 非空时该步骤用它代替 options.budget()。 */
  checkpointForStep?: (files: ProfileFile[]) => Promise<{ resumeMessages?: ModelMessage[]; budget?: BudgetTracker; checkpoint: RunAgentCheckpoint } | undefined>;
```

循环内（`const output = z.strictObject(...)` 之前）加：

```ts
    const stepCheckpoint = await options.checkpointForStep?.(pending);
```

runAgent 调用中 `budget: options.budget(),` 改为 `budget: stepCheckpoint?.budget ?? options.budget(),`；`messages: [{ role: 'user', ... }]` 改为 `messages: stepCheckpoint?.resumeMessages ?? [{ role: 'user', ... }]`；并加 `checkpoint: stepCheckpoint?.checkpoint,`。

- [ ] **Step 6: 运行确认通过 + 回归**

Run: `pnpm vitest run packages/discovery/test`
Expected: 全部 PASS

- [ ] **Step 7: 提交**

```bash
git add packages/discovery/src/synthesize-notes.ts packages/discovery/src/explore-project.ts packages/discovery/src/synthesize-profile.ts packages/discovery/test/checkpoint-forward.test.ts
git commit -m "feat(discovery): 笔记/探索/画像包装透传检查点与回放消息"
```

---

### Task 6: requirements / planner 透传检查点

**Files:**
- Modify: `packages/requirements/src/extract.ts`（`BASE_SYSTEM`/`KNOWN_SYSTEM` 加 export）
- Modify: `packages/planner/src/generate-cases.ts`（`PLAN_SYSTEM` 已导出，无需改）
- Test: `packages/requirements/test/checkpoint-forward.test.ts`（新建）

**Interfaces:**
- Consumes: Task 3 的 `RunAgentCheckpoint` / `ModelMessage`
- Produces:
  - `ExtractRequirementsOptions.resumeMessages?: ModelMessage[]; checkpoint?: RunAgentCheckpoint`；导出 `BASE_SYSTEM`、`KNOWN_SYSTEM`（宿主指纹需要 prompt 哈希）
  - `GenerateCasesOptions.resumeMessages?: ModelMessage[]; checkpoint?: RunAgentCheckpoint`

- [ ] **Step 1: 写失败测试**

新建 `packages/requirements/test/checkpoint-forward.test.ts`：

```ts
import { describe, expect, it } from 'vitest';
import { BudgetTracker } from '@crosscheck/core';
import { extractRequirements, BASE_SYSTEM, KNOWN_SYSTEM } from '../src/index';
import { scriptedModel } from '../../agent/src/testing/scripted-model';

const clauseOutput = [{ toolCalls: [{ name: 'finish', input: [{ id: 'M-AC-1', text: '支持登录', source: { file: '需求.md', line: 1, excerpt: '支持登录' }, status: 'draft' }] }] }];

const options = (model: ReturnType<typeof scriptedModel>, over: Record<string, unknown> = {}) => ({
  module: 'M', documents: [{ file: '需求.md', text: '# 需求\n支持登录' }],
  models: [{ ref: 'mock:m', model }], budget: new BudgetTracker({ steps: 10, tokens: 100_000, minutes: 5 }),
  resilience: { retries: 0, sleep: async () => {} } as const, ...over,
});

describe('extractRequirements 检查点透传', () => {
  it('system 常量可导出；blocked 保存、resumeMessages 替换首条消息', async () => {
    expect(BASE_SYSTEM).toContain('条款草稿');
    expect(KNOWN_SYSTEM).toContain('known');
    const saved: unknown[] = [];
    const failing = scriptedModel([{ error: new Error('断网') }]);
    expect((await extractRequirements(options(failing, { checkpoint: { save: async (e) => saved.push(e), clear: async () => {} } }))).status).toBe('blocked');
    expect(saved).toHaveLength(1);
    const replay = scriptedModel(clauseOutput);
    const result = await extractRequirements(options(replay, { resumeMessages: [{ role: 'user', content: '续跑' }] }));
    expect(result.status).toBe('done');
    expect(JSON.stringify(replay.doGenerateCalls[0]?.prompt)).toContain('续跑');
  });
});
```

附注：`finish` 的输入需通过 `clausesForDocuments('M', documents)` 的校验；Clause 的必填字段以 `packages/core/src/schema/` 的 `ClauseSchema` 为准（id/text/source/status 等），测试中的 clause 输出按 schema 实际必填字段补齐。

- [ ] **Step 2: 运行确认失败**

Run: `pnpm vitest run packages/requirements/test/checkpoint-forward.test.ts`
Expected: FAIL — `BASE_SYSTEM` 未导出 / 选项不存在

- [ ] **Step 3: 实现 extract.ts**

`const BASE_SYSTEM` 与 `const KNOWN_SYSTEM` 改为 `export const`；`ExtractRequirementsOptions` 增加：

```ts
  resumeMessages?: RunAgentOptions<Clause[]>['messages'];
  checkpoint?: RunAgentOptions<Clause[]>['checkpoint'];
```

`runAgent` 调用中 `messages:` 改为 `messages: options.resumeMessages ?? [原构造]`，并加 `checkpoint: options.checkpoint,`。

- [ ] **Step 4: 实现 generate-cases.ts**

`GenerateCasesOptions` 增加（类型同上，泛型为 `TestCase[]`）：

```ts
  resumeMessages?: RunAgentOptions<TestCase[]>['messages'];
  checkpoint?: RunAgentOptions<TestCase[]>['checkpoint'];
```

`runAgent` 调用中 `messages:` 改为 `messages: options.resumeMessages ?? [原构造]`，并加 `checkpoint: options.checkpoint,`。

- [ ] **Step 5: 运行确认通过 + 回归**

Run: `pnpm vitest run packages/requirements/test packages/planner/test`
Expected: 全部 PASS

- [ ] **Step 6: 提交**

```bash
git add packages/requirements/src/extract.ts packages/planner/src/generate-cases.ts packages/requirements/test/checkpoint-forward.test.ts
git commit -m "feat(requirements,planner): 条款/用例包装透传检查点"
```

---

### Task 7: CLI 检查点装配助手

**Files:**
- Create: `packages/cli/src/checkpoint.ts`
- Test: `packages/cli/test/checkpoint.test.ts`（新建）

**Interfaces:**
- Consumes: Task 2 `CheckpointStore`、Task 3 `RunAgentCheckpoint`/`AgentCheckpointEvent`/`ModelMessage`、core `contentHash`/`BudgetTracker`
- Produces:
  - `type StageFingerprint = Record<string, string>`
  - `interface StageCheckpointContext { store: CheckpointStore; id: string; stage: string; fingerprint: () => StageFingerprint | Promise<StageFingerprint>; log: (line: string) => void }`（fingerprint 惰性计算：无检查点时不付出哈希成本）
  - `loadStageCheckpoint(ctx): Promise<{ messages: ModelMessage[]; budgetSnapshot: { steps: number; tokens: number; elapsedMs: number } } | undefined>` — 指纹不匹配时清除并 log 失效项
  - `stageCheckpointHooks(ctx): RunAgentCheckpoint` — save 时合并 version/time/fingerprint/failure；异常消化并 log

- [ ] **Step 1: 写失败测试**

新建 `packages/cli/test/checkpoint.test.ts`：

```ts
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ArtifactStore, CheckpointStore } from '@crosscheck/core';
import { loadStageCheckpoint, stageCheckpointHooks } from '../src/checkpoint';

const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.map((root) => rm(root, { recursive: true, force: true }))); });

async function context(over: Record<string, unknown> = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'ckpt-cli-')); roots.push(root);
  const store = new CheckpointStore(new ArtifactStore(root));
  const log: string[] = [];
  const ctx = { store, id: 'notes-extract', stage: 'extract', fingerprint: async () => ({ files: 'sha256:same', config: 'sha256:same' }), log: (line: string) => log.push(line), ...over };
  return { root, store, ctx, log };
}

const savedState = { steps: 2, budgetSnapshot: { steps: 2, tokens: 100, elapsedMs: 5000 }, messages: [{ role: 'user' as const, content: '开始' }] };

describe('loadStageCheckpoint / stageCheckpointHooks', () => {
  it('无检查点返回 undefined 且不计算指纹', async () => {
    let computed = 0;
    const { ctx } = await context({ fingerprint: () => { computed++; return {}; } });
    expect(await loadStageCheckpoint(ctx)).toBeUndefined();
    expect(computed).toBe(0);
  });

  it('指纹匹配时返回回放消息与预算快照', async () => {
    const { store, ctx } = await context();
    await store.save({ version: 1, time: '2026-11-28T00:00:00.000Z', checkpointId: 'notes-extract', stage: 'extract', fingerprint: { files: 'sha256:same', config: 'sha256:same' }, failure: { reason: 'model-error', detail: '断网' }, state: savedState });
    const resume = await loadStageCheckpoint(ctx);
    expect(resume?.budgetSnapshot).toEqual(savedState.budgetSnapshot);
    expect(resume?.messages).toEqual([...savedState.messages, { role: 'user', content: '上次运行在第 2 轮因 断网 中断，从中断处继续；已有的工具结果仍适用，不必重复读取。' }]);
  });

  it('指纹不匹配时清除并说明变化项', async () => {
    const { store, ctx, log } = await context({ fingerprint: async () => ({ files: 'sha256:same', config: 'sha256:changed' }) });
    await store.save({ version: 1, time: '2026-11-28T00:00:00.000Z', checkpointId: 'notes-extract', stage: 'extract', fingerprint: { files: 'sha256:same', config: 'sha256:same' }, failure: { reason: 'model-error', detail: '断网' }, state: savedState });
    expect(await loadStageCheckpoint(ctx)).toBeUndefined();
    expect(log.join('\n')).toMatch(/config 已变化/);
    expect(await store.load('notes-extract')).toBeUndefined();
  });

  it('hooks 保存完整记录、done 清除；保存失败只记日志', async () => {
    const { store, ctx } = await context();
    const hooks = stageCheckpointHooks(ctx);
    await hooks.save({ reason: 'interrupted', detail: '用户中断', ...savedState });
    const saved = await store.load('notes-extract');
    expect(saved).toMatchObject({ version: 1, checkpointId: 'notes-extract', stage: 'extract', fingerprint: { files: 'sha256:same', config: 'sha256:same' }, failure: { reason: 'interrupted', detail: '用户中断' } });
    await hooks.clear();
    expect(await store.load('notes-extract')).toBeUndefined();
    const broken = stageCheckpointHooks({ ...ctx, store: new CheckpointStore(new ArtifactStore(path.join(ctx.store === undefined ? '.' : '.', '不存在-拒绝写入'))) });
    // 保存失败不得抛出：日志记录后继续
    await expect(broken.save({ reason: 'model-error', detail: 'x', ...savedState })).resolves.toBeUndefined();
  });
});
```

- [ ] **Step 2: 运行确认失败**

Run: `pnpm vitest run packages/cli/test/checkpoint.test.ts`
Expected: FAIL — 模块不存在

- [ ] **Step 3: 实现**

新建 `packages/cli/src/checkpoint.ts`：

```ts
import { checkpointResumeMessage, type AgentCheckpointEvent, type ModelMessage, type RunAgentCheckpoint } from '@crosscheck/agent';
import type { CheckpointStore } from '@crosscheck/core';
import path from 'node:path';

export type StageFingerprint = Record<string, string>;

export interface StageCheckpointContext {
  store: CheckpointStore;
  id: string;
  stage: string;
  /** 惰性计算：无检查点时不付出哈希成本。 */
  fingerprint: () => StageFingerprint | Promise<StageFingerprint>;
  log: (line: string) => void;
}

export interface StageResume {
  messages: ModelMessage[];
  budgetSnapshot: { steps: number; tokens: number; elapsedMs: number };
}

/** 载入检查点：无检查点返回 undefined；指纹不匹配清除并从头开始。 */
export async function loadStageCheckpoint(ctx: StageCheckpointContext): Promise<StageResume | undefined> {
  const saved = await ctx.store.load(ctx.id);
  if (!saved) return undefined;
  const fingerprint = await ctx.fingerprint();
  const changed = [...new Set([...Object.keys(saved.fingerprint), ...Object.keys(fingerprint)])].filter((key) => saved.fingerprint[key] !== fingerprint[key]);
  if (changed.length) {
    await ctx.store.clear(ctx.id);
    ctx.log(`检查点失效（${changed.join('、')} 已变化），从头开始`);
    return undefined;
  }
  ctx.log(`从上次中断处继续（已完成 ${saved.state.steps} 轮）`);
  return { messages: [...saved.state.messages, checkpointResumeMessage(saved.state.steps, saved.failure.detail)], budgetSnapshot: saved.state.budgetSnapshot };
}

/** blocked 保存、done 清除；保存/清除失败只记日志，不影响主流程。 */
export function stageCheckpointHooks(ctx: StageCheckpointContext): RunAgentCheckpoint {
  return {
    save: async (event: AgentCheckpointEvent) => {
      try {
        await ctx.store.save({
          version: 1, time: new Date().toISOString(), checkpointId: ctx.id, stage: ctx.stage,
          fingerprint: await ctx.fingerprint(), failure: { reason: event.reason, detail: event.detail },
          state: { steps: event.steps, budgetSnapshot: event.budgetSnapshot, messages: event.messages },
        });
      } catch (error) { ctx.log(`检查点保存失败：${error instanceof Error ? error.message : String(error)}`); }
    },
    clear: async () => { try { await ctx.store.clear(ctx.id); } catch { /* 清理失败不影响结果 */ } },
  };
}
```

附注：`path` 仅在测试里用到真实路径时才需要；实现文件若未用到则删除该 import（不保留未用导入）。

- [ ] **Step 4: 运行确认通过**

Run: `pnpm vitest run packages/cli/test/checkpoint.test.ts`
Expected: PASS (4 tests)

- [ ] **Step 5: 提交**

```bash
git add packages/cli/src/checkpoint.ts packages/cli/test/checkpoint.test.ts
git commit -m "feat(cli): 阶段检查点装配助手"
```

---

### Task 8: init 笔记阶段接入（旗舰集成测试）

**Files:**
- Modify: `packages/cli/src/init.ts`（`generateNotes`）
- Test: `packages/cli/test/checkpoint-init.test.ts`（新建）

**Interfaces:**
- Consumes: Task 4 `projectFileFingerprints`、Task 5 `synthesizeNotes` 新选项、Task 7 助手
- Produces: init 笔记阶段检查点 `notes-extract`；后续阶段可复用同一组装模式

- [ ] **Step 1: 写失败测试（init 中断 → 续跑成功）**

新建 `packages/cli/test/checkpoint-init.test.ts`：

```ts
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it } from 'vitest';
import type { CliArgs } from '../src/args';
import { initCommand } from '../src/init';
import { scriptedModel } from '../../agent/src/testing/scripted-model';

const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.map((root) => rm(root, { recursive: true, force: true }))); });

async function makeProject() {
  const root = await mkdtemp(path.join(os.tmpdir(), 'ckpt-init-')); roots.push(root);
  const home = path.join(root, 'user');
  await mkdir(path.join(home, '.crosscheck'), { recursive: true });
  await writeFile(path.join(home, '.crosscheck', 'config.yaml'), JSON.stringify({ models: { extractor: 'mock:x', planner: 'mock:p', executor: 'mock:e', reviewer: 'mock:r' }, providers: { mock: { type: 'openai', baseURL: 'https://example.invalid/v1', apiKey: 'fixture-key' } } }));
  await writeFile(path.join(root, 'README.md'), '# 示例项目\n');
  return { root, home };
}

const argsOf = (root: string) => ({ command: 'init', project: root } as CliArgs);
const NOTES = '# 项目笔记\n\n## 需求文档\n\n未发现';

it('init 笔记阶段中断后重跑从检查点续跑并清除', async () => {
  const { root, home } = await makeProject();
  const first = scriptedModel([{ toolCalls: [{ name: 'list_dir', input: {} }] }, { error: new Error('网络中断') }]);
  const deps = { userConfigHome: home, modelOptions: { env: {}, factories: { openai: () => first } } };
  expect(await initCommand(argsOf(root), () => {}, deps)).toBe(2);
  const saved = JSON.parse(await readFile(path.join(root, '.crosscheck', 'checkpoints', 'notes-extract.json'), 'utf8'));
  expect(saved).toMatchObject({ version: 1, checkpointId: 'notes-extract', stage: 'extract', failure: { reason: 'model-error', detail: '网络中断' } });
  expect(saved.state.steps).toBe(1);
  expect(saved.fingerprint.files).toMatch(/^sha256:/);

  const second = scriptedModel([{ toolCalls: [{ name: 'finish', input: { markdown: NOTES } }] }]);
  const log: string[] = [];
  expect(await initCommand(argsOf(root), (line) => log.push(line), { userConfigHome: home, modelOptions: { env: {}, factories: { openai: () => second } } })).toBe(0);
  expect(log.join('\n')).toMatch(/从上次中断处继续（已完成 1 轮）/);
  // 回放：第二次请求包含上次的 list_dir 工具调用结果与续跑消息
  const prompt = JSON.stringify(second.doGenerateCalls[0]?.prompt);
  expect(prompt).toContain('list_dir');
  expect(prompt).toContain('上次运行在第 1 轮');
  expect(await readdir(path.join(root, '.crosscheck', 'checkpoints'))).toEqual([]);
});

it('现场变化时检查点失效并从头开始', async () => {
  const { root, home } = await makeProject();
  const first = scriptedModel([{ toolCalls: [{ name: 'list_dir', input: {} }] }, { error: new Error('网络中断') }]);
  expect(await initCommand(argsOf(root), () => {}, { userConfigHome: home, modelOptions: { env: {}, factories: { openai: () => first } } })).toBe(2);
  await writeFile(path.join(root, 'README.md'), '# 修改后的项目\n');
  const log: string[] = [];
  const second = scriptedModel([{ toolCalls: [{ name: 'list_dir', input: {} }] }, { toolCalls: [{ name: 'finish', input: { markdown: NOTES } }] }]);
  expect(await initCommand(argsOf(root), (line) => log.push(line), { userConfigHome: home, modelOptions: { env: {}, factories: { openai: () => second } } })).toBe(0);
  expect(log.join('\n')).toMatch(/检查点失效（files 已变化）/);
  expect(JSON.stringify(second.doGenerateCalls[0]?.prompt)).not.toContain('上次运行在第');
});
```

- [ ] **Step 2: 运行确认失败**

Run: `pnpm vitest run packages/cli/test/checkpoint-init.test.ts`
Expected: FAIL — 中断后没有生成 checkpoints 目录 / 第二次运行日志无续跑

- [ ] **Step 3: 实现 generateNotes 接入**

在 `packages/cli/src/init.ts`：

3a. import 增加：

```ts
import { BudgetTracker, contentHash } from '@crosscheck/core';
```
（`BudgetTracker` 已在 import 中，合并即可。）以及：

```ts
import { NOTES_SYSTEM, projectFileFingerprints } from '@crosscheck/discovery';
```
（`NOTES_SYSTEM` 是否已由 discovery 导出需确认；若未导出，在 `packages/discovery/src/index.ts` 加 `export * from './synthesize-notes'` 或补充具名导出。）

```ts
import { loadStageCheckpoint, stageCheckpointHooks } from './checkpoint';
import { CheckpointStore } from '@crosscheck/core';
```

3b. `generateNotes` 中 `const models = resolveModels(...)` 之后、`withCliProgress` 之前插入：

```ts
  const store = new CheckpointStore(artifacts);
  const stage = { store, id: 'notes-extract', stage: 'extract', log, fingerprint: async () => ({
    files: contentHash(await projectFileFingerprints(args.project, walk.files, sig)),
    config: contentHash(config),
    models: contentHash(models.map((c) => c.ref)),
    system: contentHash(NOTES_SYSTEM),
  }) };
  const resume = await loadStageCheckpoint(stage);
```

3c. `synthesizeNotes` 调用参数修改：

```ts
  const result = await withCliProgress((line) => log(redactor.text(line)), () => synthesizeNotes({
    projectRoot: args.project, files: walk.files, diagnostics: walk.diagnostics.map((line) => redactor.text(line)),
    previous: args.refresh && existing !== undefined ? redactor.text(existing) : undefined,
    clean: (text) => redactor.text(text),
    models,
    budget: resume ? () => BudgetTracker.resume(config.budget.discovery, resume.budgetSnapshot) : () => new BudgetTracker(config.budget.discovery),
    resumeMessages: resume?.messages, checkpoint: stageCheckpointHooks(stage),
    signal: sig, resilience, usageObserver: ..., usageObservationScope,
  })).catch(...).finally(writeDiagnostics);
```

（保持原调用中已有的 signal/resilience/usageObserver/usageObservationScope 参数不变，只加 budget 分支、resumeMessages、checkpoint 三个键。）

- [ ] **Step 4: 运行确认通过 + 回归**

Run: `pnpm vitest run packages/cli/test/checkpoint-init.test.ts packages/cli/test/impact.test.ts`
Expected: PASS；既有 init 相关测试不回归（若存在直接测 initCommand 的测试，确认无检查点时行为不变）

- [ ] **Step 5: 全量类型检查**

Run: `pnpm typecheck`
Expected: exit 0

- [ ] **Step 6: 提交**

```bash
git add packages/cli/src/init.ts packages/cli/test/checkpoint-init.test.ts packages/discovery/src/index.ts
git commit -m "feat(init): 笔记生成阶段断点续跑"
```

---

### Task 9: reqs / plan 接入

**Files:**
- Modify: `packages/cli/src/reqs.ts`
- Modify: `packages/cli/src/plan.ts`
- Test: `packages/cli/test/checkpoint-reqs.test.ts`（新建）

**Interfaces:**
- Consumes: Task 6 新选项与导出的 `BASE_SYSTEM`/`KNOWN_SYSTEM`/`PLAN_SYSTEM`、Task 7 助手
- Produces: 检查点 id `reqs:<module>` 与 `plan:<module>`（`/` 等非法文件字符经 module 名约束 `^[A-Za-z0-9_-]+$` 天然安全）

- [ ] **Step 1: 写失败测试（reqs 中断 → 续跑成功）**

新建 `packages/cli/test/checkpoint-reqs.test.ts`：

```ts
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { ArtifactStore } from '@crosscheck/core';
import type { CliArgs } from '../src/args';
import { reqsCommand } from '../src/reqs';
import { scriptedModel } from '../../agent/src/testing/scripted-model';

const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.map((root) => rm(root, { recursive: true, force: true }))); });

async function makeProject() {
  const root = await mkdtemp(path.join(os.tmpdir(), 'ckpt-reqs-')); roots.push(root);
  const home = path.join(root, 'user');
  await mkdir(path.join(home, '.crosscheck'), { recursive: true });
  await writeFile(path.join(home, '.crosscheck', 'config.yaml'), JSON.stringify({
    models: { extractor: 'mock:x', planner: 'mock:p', executor: 'mock:e', reviewer: 'mock:r' },
    providers: { mock: { type: 'openai', baseURL: 'https://example.invalid/v1', apiKey: 'fixture-key' } },
    requirementsDocs: ['docs/需求.md'],
  }));
  await mkdir(path.join(root, 'docs'), { recursive: true });
  await writeFile(path.join(root, 'docs', '需求.md'), '# 需求\n\n系统支持登录。');
  await new ArtifactStore(root).writeYaml('config.yaml', {});
  return { root, home };
}

const argsOf = (root: string) => ({ command: 'reqs', project: root, modules: ['M'] } as unknown as CliArgs);
const CLAUSE = [{ id: 'M-AC-1', text: '系统支持登录', source: { file: 'docs/需求.md', line: 2, excerpt: '系统支持登录。' }, status: 'draft' }];

it('reqs 中断后重跑从检查点续跑', async () => {
  const { root, home } = await makeProject();
  const first = scriptedModel([{ error: new Error('网络中断') }]);
  expect(await reqsCommand(argsOf(root), () => {}, { userConfigHome: home, modelOptions: { env: {}, factories: { openai: () => first } } })).toBe(2);
  const saved = JSON.parse(await readFile(path.join(root, '.crosscheck', 'checkpoints', 'reqs_M.json'), 'utf8'));
  expect(saved).toMatchObject({ checkpointId: 'reqs:M', failure: { reason: 'model-error' } });
  // 注意：JSON 文件名含冒号——Windows 文件名不允许冒号！checkpointId 中的 ':' 必须替换，见 Step 3 附注。
});
```

**⚠ 附注（此测试驱动一个实现决策）**：checkpointId 若含 `:`，Windows 上不能作为文件名。checkpointId 生成规则改为：id 内的 `:` 一律写成 `_`（`reqs:M` → `reqs_M`），但记录体内保留原始 id（`checkpointId: 'reqs:M'`）。实现方式：`CheckpointStore` 的 save/load/clear 里对文件名做 `id.replaceAll(':', '_')`。上面测试的断言按此规则写：文件名断言用 `reqs_M.json`，记录体断言用 `checkpointId === 'reqs:M'`。

补充第二个测试（续跑成功）：

```ts
it('reqs 续跑后写入条款草稿并清除检查点', async () => {
  const { root, home } = await makeProject();
  const first = scriptedModel([{ error: new Error('网络中断') }]);
  expect(await reqsCommand(argsOf(root), () => {}, { userConfigHome: home, modelOptions: { env: {}, factories: { openai: () => first } } })).toBe(2);
  const log: string[] = [];
  const second = scriptedModel([{ toolCalls: [{ name: 'finish', input: CLAUSE }] }]);
  expect(await reqsCommand(argsOf(root), (line) => log.push(line), { userConfigHome: home, modelOptions: { env: {}, factories: { openai: () => second } } })).toBe(0);
  expect(log.join('\n')).toMatch(/从上次中断处继续/);
  expect(JSON.stringify(second.doGenerateCalls[0]?.prompt)).toContain('上次运行在第');
  expect(await new ArtifactStore(root).readBytes('requirements/M.yaml')).toBeDefined();
});
```

（Clause 输出必须通过 `clausesForDocuments('M', documents)` 校验；`status` 等必填字段以 `ClauseSchema` 实际定义为准，实现者按 schema 修正 `CLAUSE` 常量。）

- [ ] **Step 2: 运行确认失败**

Run: `pnpm vitest run packages/cli/test/checkpoint-reqs.test.ts`
Expected: FAIL — 无检查点生成

- [ ] **Step 3: 实现 CheckpointStore 文件名规则**

`packages/core/src/store/checkpoint.ts` 加私有方法并在 save/load/clear 使用：

```ts
  private rel(id: string): string { return `checkpoints/${id.replaceAll(':', '_')}.json`; }
```

- [ ] **Step 4: 实现 reqsCommand 接入**

`packages/cli/src/reqs.ts` import 增加：

```ts
import { BudgetTracker, CheckpointStore, contentHash } from '@crosscheck/core';
import { BASE_SYSTEM, KNOWN_SYSTEM } from '@crosscheck/requirements';
import { loadStageCheckpoint, stageCheckpointHooks } from './checkpoint';
```

`extractRequirements` 调用前插入（`models` 解析之后）：

```ts
    const store = new CheckpointStore(artifacts);
    const system = approved.length ? `${BASE_SYSTEM}${KNOWN_SYSTEM}` : BASE_SYSTEM;
    const stage = { store, id: `reqs:${module}`, stage: 'extract', log, fingerprint: async () => ({
      config: contentHash(config), documents: contentHash(documents), known: contentHash(approved),
      models: contentHash(models.map((c) => c.ref)), system: contentHash(system),
    }) };
    const resume = await loadStageCheckpoint(stage);
```

`extractRequirements` 调用参数修改：

```ts
    const result = await extractRequirements({
      module, documents, known: approved, models,
      budget: resume ? BudgetTracker.resume(config.budget.perCase, resume.budgetSnapshot) : new BudgetTracker(config.budget.perCase),
      resumeMessages: resume?.messages, checkpoint: stageCheckpointHooks(stage),
      signal: sig, resilience: deps.resilience,
      usageObserver: ..., usageObservationScope,
    }).catch(...);
```

（保持原调用中 signal/resilience/usageObserver/usageObservationScope 不变。）

- [ ] **Step 5: 实现 planCommand 接入**

`packages/cli/src/plan.ts` 同样接入（`generateCases` 调用前）：

```ts
    const store = new CheckpointStore(artifacts);
    const stage = { store, id: `plan:${module}`, stage: 'plan', log, fingerprint: async () => ({
      config: contentHash(config), clauses: contentHash(ready), knownCases: contentHash(approved), profile: contentHash(profile),
      models: contentHash(models.map((c) => c.ref)), system: contentHash(PLAN_SYSTEM),
    }) };
    const resume = await loadStageCheckpoint(stage);
```

import 增加 `PLAN_SYSTEM`（来自 `@crosscheck/planner`，已导出）与 Task 7 助手、`CheckpointStore`/`contentHash`。`generateCases` 参数加：

```ts
      budget: resume ? BudgetTracker.resume(config.budget.perCase, resume.budgetSnapshot) : new BudgetTracker(config.budget.perCase),
      resumeMessages: resume?.messages, checkpoint: stageCheckpointHooks(stage),
```

- [ ] **Step 6: 运行确认通过 + 回归**

Run: `pnpm vitest run packages/cli/test/checkpoint-reqs.test.ts packages/core/test/checkpoint-store.test.ts packages/requirements/test packages/planner/test`
Expected: 全部 PASS（Task 2 的 store 测试补充文件名规则断言：`checkpointId: 'reqs:M'` 落盘为 `reqs_M.json`——在该测试文件追加一条用例）

- [ ] **Step 7: 提交**

```bash
git add packages/cli/src/reqs.ts packages/cli/src/plan.ts packages/cli/test/checkpoint-reqs.test.ts packages/core/src/store/checkpoint.ts packages/core/test/checkpoint-store.test.ts
git commit -m "feat(cli): reqs/plan 阶段断点续跑"
```

---

### Task 10: profile 阶段接入（探索 + 画像合成）

**Files:**
- Modify: `packages/cli/src/profile.ts`
- Test: `packages/cli/test/checkpoint-profile.test.ts`（新建）

**Interfaces:**
- Consumes: Task 5 的 `exploreProject` 新选项与 `synthesizeProfile` 的 `checkpointForStep`、Task 7 助手
- Produces: 检查点 id `profile-explore` 与 `profile-synthesize:<files join '+'>`（文件名同样经 Task 9 的 `:` → `_` 规则落盘）

- [ ] **Step 1: 写失败测试（探索中断 → 续跑）**

新建 `packages/cli/test/checkpoint-profile.test.ts`。fixture 复用 `packages/tui/test/fixture.ts` 的 `createProject`/`PROFILE_FILES_CONTENT`（session.test.ts 已有用法：`createProject()` 返回 `{ root }`，项目内已写入笔记并确认）。测试：

```ts
import { readdir, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it } from 'vitest';
import type { CliArgs } from '../src/args';
import { profileCommand } from '../src/profile';
import { scriptedModel } from '../../agent/src/testing/scripted-model';
import { cleanupProjects, createProject } from '../../tui/test/fixture';

afterEach(async () => { await cleanupProjects(); });

const argsOf = (root: string) => ({ command: 'profile', project: root } as CliArgs);

it('profile 探索阶段中断后重跑从检查点续跑', async () => {
  const { root } = await createProject();
  const home = path.join(root, 'user');
  const first = scriptedModel([{ toolCalls: [{ name: 'read_file', input: { path: 'README.md' } }] }, { error: new Error('网络中断') }]);
  expect(await profileCommand(argsOf(root), () => {}, { userConfigHome: home, modelOptions: { env: {}, factories: { openai: () => first } } })).toBe(2);
  const saved = JSON.parse((await import('node:fs/promises')).readFile(path.join(root, '.crosscheck', 'checkpoints', 'profile-explore.json'), 'utf8').toString());
  expect(saved.state.steps).toBe(1);

  const log: string[] = [];
  const second = scriptedModel([{ toolCalls: [{ name: 'finish', input: { findings: [] } }] }]);
  expect(await profileCommand(argsOf(root), (line) => log.push(line), { userConfigHome: home, modelOptions: { env: {}, factories: { openai: () => second } } })).toBe(2);
  // 探索续跑成功后进入画像合成；合成步骤模型脚本耗尽导致失败退出 2，但探索检查点已清除
  expect(log.join('\n')).toMatch(/从上次中断处继续（已完成 1 轮）/);
  expect(await readdir(path.join(root, '.crosscheck', 'checkpoints'))).toEqual(['profile-synthesize_environments.yaml.json']);
});
```

附注：
- `createProject` fixture 的实际返回与笔记确认状态以 `packages/tui/test/fixture.ts` 为准（session.test.ts:47 附近有用法）；若该 fixture 未预置已确认笔记，则在测试里用 `Approvals` + `notes.md` 显式确认（参照 e2e.test.ts:51-54 的 `approvals.approve('notes', 'project', ...)` 写法，确认人用 `AUTO_REVIEWER` 或 `'人工'`）。
- `read_file` 工具的输入参数以 `createProjectTools` 的 input schema 为准（`path` 必填、可选 startLine/lineCount）。
- `finish` 的 findings 输出必须通过 `EXPLORE_OUTPUT`（`FindingSchema` 数组）校验，空数组合法。

- [ ] **Step 2: 运行确认失败**

Run: `pnpm vitest run packages/cli/test/checkpoint-profile.test.ts`
Expected: FAIL — 无检查点生成

- [ ] **Step 3: 实现 profileCommand 接入**

`packages/cli/src/profile.ts` import 增加：

```ts
import { BudgetTracker, CheckpointStore, contentHash } from '@crosscheck/core';
import { EXPLORE_SYSTEM, NOTES_SYSTEM, SYNTHESIS_SYSTEM, projectFileFingerprints } from '@crosscheck/discovery';
import { loadStageCheckpoint, stageCheckpointHooks, type StageCheckpointContext } from './checkpoint';
```

3a. 探索阶段（`exploreProject` 调用处，`walk` 之后）。文件内容哈希存入 `filesHash` 供合成阶段复用：

```ts
    const store = new CheckpointStore(artifacts);
    const filesHash = contentHash(await projectFileFingerprints(args.project, walk.files, sig));
    const stage = { store, id: 'profile-explore', stage: 'extract', log, fingerprint: async () => ({
      files: filesHash, config: contentHash(config), notes: contentHash(notes ?? ''),
      models: contentHash(models.map((c) => c.ref)), system: contentHash(EXPLORE_SYSTEM),
    }) };
    const resume = await loadStageCheckpoint(stage);
```

`exploreProject` 参数加：

```ts
        budget: resume ? () => BudgetTracker.resume(config.budget.discovery, resume.budgetSnapshot) : () => new BudgetTracker(config.budget.discovery),
        resumeMessages: resume?.messages, checkpoint: stageCheckpointHooks(stage),
```

3b. 画像合成阶段（`synthesizeProfile` 调用处）。文件指纹只算一次，探索与合成共用（3a 中把 `contentHash(await projectFileFingerprints(...))` 的结果存到 `const filesHash`，3b 直接引用）：

```ts
    const store = new CheckpointStore(artifacts);
    const synthBase = { store, stage: 'extract', log };
    const synthFingerprint = () => ({
      files: filesHash, config: contentHash(config), notes: contentHash(notes ?? ''),
      models: contentHash(models.map((c) => c.ref)), system: contentHash(SYNTHESIS_SYSTEM),
    });

    const result = await synthesizeProfile({
      facts: redactor.value([...scan.facts, ...explored]),
      notes: redactor.text(notes),
      existing: sanitizeContext(redactor.value(existing)),
      cleanContext: (value) => redactor.value(value),
      models,
      budget: () => new BudgetTracker(config.budget.perCase),
      checkpointForStep: async (files) => {
        const step = { ...synthBase, id: `profile-synthesize:${files.join('+')}`, fingerprint: synthFingerprint };
        const stepResume = await loadStageCheckpoint(step);
        return {
          resumeMessages: stepResume?.messages,
          budget: stepResume ? BudgetTracker.resume(config.budget.perCase, stepResume.budgetSnapshot) : undefined,
          checkpoint: stageCheckpointHooks(step),
        };
      },
      signal: sig,
      resilience: deps.resilience,
      ...usage,
    });
```

（保持原调用中 signal/resilience/...usage 参数不变，只加 `checkpointForStep`。每步骤预算独立：有检查点续跑时用预扣后的 tracker，否则用原工厂。）

- [ ] **Step 4: 运行确认通过 + 回归**

Run: `pnpm vitest run packages/cli/test/checkpoint-profile.test.ts packages/discovery/test/checkpoint-forward.test.ts packages/cli/test/impact.test.ts`
Expected: 全部 PASS

- [ ] **Step 5: 提交**

```bash
git add packages/cli/src/profile.ts packages/cli/test/checkpoint-profile.test.ts packages/discovery/src/synthesize-profile.ts packages/discovery/test/checkpoint-forward.test.ts
git commit -m "feat(profile): 探索与画像合成阶段断点续跑"
```

---

### Task 11: 收尾验证

**Files:** 无新改动；修复验证中发现的问题

- [ ] **Step 1: 全量测试**

Run: `pnpm test`
Expected: 无新增失败（已知既有失败清单：`packages/report/test/report.test.ts`、`packages/tools/test/task7-fixtures-profile.test.ts`、`packages/cli/test/impact-git.test.ts`、`packages/cli/test/e2e.test.ts` 共 9 条，与本计划无关）

- [ ] **Step 2: 类型检查**

Run: `pnpm typecheck`
Expected: exit 0

- [ ] **Step 3: 手工冒烟（可选，有真实模型配置时）**

在一个小项目上跑 `crosscheck init`，中断后重跑确认日志出现"从上次中断处继续"。

- [ ] **Step 4: spec 对照确认**

逐条核对 spec 的测试要点 1-7（`docs/superpowers/specs/2026-11-28-agent-checkpoint-resume-design.md`）都有对应测试：
1. 保存/回放后成功提交 → Task 8 测试 1
2. 指纹失效 → Task 8 测试 2、Task 7 测试 3
3. 预算预扣 → Task 1、Task 7 测试 2
4. 续跑消息注入位置 → Task 3/5/6/8 各回放断言
5. reported/invalid-output 不保存 → Task 3 测试 3
6. done 清除 + 阶段 A 成功后 B 失败 → Task 3 测试 2、Task 10 测试 1（末尾断言）
7. 损坏检查点 → Task 2 测试 2

若有缺口，补测试后提交：

```bash
git add -A
git commit -m "test: 断点续跑 spec 测试要点补齐"
```
