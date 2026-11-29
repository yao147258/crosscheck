# budget.minutes 支持显式 null（不限时）实现计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 项目/全局配置的 `budget.perCase.minutes` 与 `budget.discovery.minutes` 支持 `null`（不限时）；省略时保持现有默认值不变。

**Architecture:** `BudgetLimitsSchema` / `DiscoveryBudgetSchema` 的 `minutes` 改为 `nullish`（解析后类型 `number | null`）；`BudgetTracker` 以 `null` 为唯一"不限时"内部表示（`remainingMs()` 返回 `Infinity`）；两个消费点（agent 循环的 `AbortSignal.timeout`、runner 的死线 `setTimeout`）在非有限时长时跳过，因为 Node 对 `Infinity`/超过 2^31-1 的延迟会钳到 1ms 立即触发。

**Tech Stack:** TypeScript (ESM, strict)、zod v4、vitest 5、pnpm workspace。

**Spec:** `docs/superpowers/specs/2026-11-29-budget-optional-minutes-design.md`

## Global Constraints

- 所有代码注释、日志与错误消息用简体中文；标识符用英文。
- Node >=22.12，pnpm 9；包间源码以 TS 直接引用，只有 CLI 经 esbuild 打包。
- 省略 `minutes` 的行为不得改变：perCase 默认 10 分钟、discovery 默认 15 分钟（`packages/core/test/user-config.test.ts:68`、`packages/core/test/schema.test.ts:73-85` 是既有守护）。
- 运行快照持久化并离线重验：旧快照（数字 minutes）必须照常解析，新快照（null）也必须可解析。
- `CONFIG_TEMPLATE`（`packages/cli/src/init.ts:21`）不改，`init` 默认配置仍写 `minutes: 10`。
- 报告 HTML（`packages/report/src/html.ts`）只展示已消耗用量（steps/tokens/elapsedMs），不展示 `limits.minutes`，无需改动（spec §4 的 HTML 一条有误，Task 4 修正 spec）。
- 测试命令在仓库根目录运行；单文件：`pnpm vitest run <文件路径>`。

---

### Task 1: Schema 可空 + BudgetTracker 不限时语义

`minutes` 的类型变化会让 `budget.ts` 的算术表达式无法通过 typecheck，因此 schema 与 tracker 必须在同一个 task 内完成。

**Files:**
- Modify: `packages/core/src/schema/config.ts:26-39`（`BudgetLimitsSchema`、`DiscoveryBudgetSchema`）
- Modify: `packages/core/src/budget/budget.ts`（`exhausted`、`overrun`、`remainingMs`、`child`、类注释）
- Test: `packages/core/test/config-budget.test.ts`、`packages/core/test/budget.test.ts`、`packages/core/test/budget-child.test.ts`

**Interfaces:**
- Consumes: 无（最底层改动）。
- Produces: `BudgetLimits = { steps: number; tokens: number; minutes: number | null }`；`BudgetTracker.remainingMs(): number` 在不限时（自身与所有父账本均不限时）时返回 `Infinity`；`BudgetTracker.child(cap: Partial<BudgetLimits>, share?)` 中 `cap.minutes` 为 `null` 视为未指定（沿用父账本推算），派生结果非有限时归一化为 `null`。后续 Task 2/3 依赖 `remainingMs()` 返回 `Infinity` 这一行为。

- [ ] **Step 1: 写失败测试 —— config-budget.test.ts 追加用例**

在 `packages/core/test/config-budget.test.ts` 的 `describe('扫描预算配置')` 内追加：

```ts
  it('minutes 显式 null 表示不限时', () => {
    expect(ProjectConfigSchema.parse({ budget: { perCase: { minutes: null } } }).budget.perCase).toEqual({ steps: 60, tokens: 400000, minutes: null });
    expect(ProjectConfigSchema.parse({ budget: { discovery: { minutes: null } } }).budget.discovery).toEqual({ steps: 80, tokens: 600000, minutes: null });
  });
```

- [ ] **Step 2: 写失败测试 —— budget.test.ts 追加不限时行为**

在 `packages/core/test/budget.test.ts` 末尾（`describe('BudgetTracker.resume')` 之后）追加：

```ts
describe('BudgetTracker.minutes 为 null（不限时）', () => {
  const unlimited = { steps: 2, tokens: 100, minutes: null };

  it('时长再久也不触发 exhausted，步数预算仍然生效', () => {
    let t = 0;
    const b = new BudgetTracker(unlimited, () => t);
    t = 365 * 24 * 60 * 60_000;
    b.recordStep();
    b.recordStep();
    expect(b.exhausted()).toBe('步数预算耗尽（2/2）');
  });

  it('时长再久也不触发 overrun，token 预算仍然生效', () => {
    let t = 0;
    const b = new BudgetTracker(unlimited, () => t);
    t = 365 * 24 * 60 * 60_000;
    b.recordTokens(101);
    expect(b.overrun()).toBe('token 预算耗尽（101/100）');
  });

  it('remainingMs 与 remaining().ms 为 Infinity', () => {
    let t = 0;
    const b = new BudgetTracker(unlimited, () => t);
    t = 60_000;
    expect(b.remainingMs()).toBe(Infinity);
    expect(b.remaining()).toEqual({ steps: 2, tokens: 100, ms: Infinity });
  });

  it('resume 保持不限时', () => {
    const tracker = BudgetTracker.resume({ steps: 10, tokens: 1000, minutes: null }, { steps: 4, tokens: 600 });
    expect(tracker.remainingMs()).toBe(Infinity);
    expect(tracker.exhausted()).toBeNull();
  });
});
```

- [ ] **Step 3: 写失败测试 —— budget-child.test.ts 追加子账本用例**

在 `packages/core/test/budget-child.test.ts` 的 `describe('BudgetTracker.child')` 内追加：

```ts
  it('不限时父账本的子账本同样不限时', () => {
    const parent = new BudgetTracker({ steps: 10, tokens: 1000, minutes: null }, () => 0);
    const child = parent.child();
    expect(child.remainingMs()).toBe(Infinity);
    expect(child.exhausted()).toBeNull();
  });

  it('cap.minutes 有限时子账本仍受限', () => {
    const clock = { t: 0 };
    const parent = new BudgetTracker({ steps: 10, tokens: 1000, minutes: null }, () => clock.t);
    const child = parent.child({ minutes: 1 });
    clock.t = 60_000;
    expect(child.exhausted()).toBe('时长预算耗尽（1 分钟）');
    expect(parent.exhausted()).toBeNull();
  });

  it('cap.minutes 为 null 时视为未指定，沿用父账本推算', () => {
    const parent = new BudgetTracker({ steps: 10, tokens: 1000, minutes: 10 }, () => 0);
    const child = parent.child({ minutes: null });
    expect(Number.isFinite(child.remainingMs())).toBe(true);
    expect(child.remainingMs()).toBeLessThanOrEqual(5 * 60_000);
  });
```

说明：`cap.minutes 有限时子账本仍受限` 在旧实现下也会通过（回归保护，防止实现时把 cap 语义改坏）；主红测试是不限时父账本与 resume 用例。

- [ ] **Step 4: 运行测试确认失败**

Run: `pnpm vitest run packages/core/test/config-budget.test.ts packages/core/test/budget.test.ts packages/core/test/budget-child.test.ts`
Expected: FAIL —— schema 用例报 zod 校验拒绝 null；tracker 用例报实际为 `时长预算耗尽（null 分钟）` / `remainingMs` 为 `0` 而非 `Infinity`。

- [ ] **Step 5: 实现 schema**

`packages/core/src/schema/config.ts` 中两个 schema 的 `minutes` 行替换（其余行不动）：

```ts
export const BudgetLimitsSchema = z.object({
  steps: z.number().int().positive().default(60),
  tokens: z.number().int().positive().default(400000),
  /** 显式 null 表示不限时；省略时仍取默认值 10。 */
  minutes: z.number().positive().nullish().default(10),
});
export type BudgetLimits = z.infer<typeof BudgetLimitsSchema>;

/** 扫描（init 笔记、profile 探索）预算，需多轮读文件，缺省值高于单用例预算。 */
export const DiscoveryBudgetSchema = z.object({
  steps: z.number().int().positive().default(80),
  tokens: z.number().int().positive().default(600000),
  /** 显式 null 表示不限时；省略时仍取默认值 15。 */
  minutes: z.number().positive().nullish().default(15),
});
```

- [ ] **Step 6: 实现 BudgetTracker**

`packages/core/src/budget/budget.ts` 整体替换为：

```ts
import type { BudgetLimits } from '../schema/config';

/** 单个用例的步数 / token / 时长预算；minutes 为 null 表示不限时，且内部不使用其他"无限"表示。 */
export class BudgetTracker {
  private steps = 0;
  private tokens = 0;
  private readonly startedAt: number;

  constructor(
    private readonly limits: BudgetLimits,
    private readonly now: () => number = Date.now,
    /** 子账本的父账本：记录同时计入，父耗尽时子同样耗尽 */
    private readonly parent?: BudgetTracker,
  ) {
    this.startedAt = now();
  }

  recordStep(): void {
    this.steps++;
    this.parent?.recordStep();
  }

  recordTokens(n: number): void {
    this.tokens += n;
    this.parent?.recordTokens(n);
  }

  /** 已耗尽时返回原因，否则返回 null */
  exhausted(): string | null {
    const { steps, tokens, minutes } = this.limits;
    if (this.steps >= steps) return `步数预算耗尽（${this.steps}/${steps}）`;
    if (this.tokens >= tokens) return `token 预算耗尽（${this.tokens}/${tokens}）`;
    if (minutes !== null && this.now() - this.startedAt >= minutes * 60_000) return `时长预算耗尽（${minutes} 分钟）`;
    return this.parent?.exhausted() ?? null;
  }

  /** 剩余时长（毫秒），不会为负；不限时返回 Infinity。取整避免 AbortSignal.timeout 等 API 要求整数而偶发崩溃 */
  remainingMs(): number {
    const { minutes } = this.limits;
    const own = minutes === null ? Infinity : Math.max(0, Math.round(minutes * 60_000 - (this.now() - this.startedAt)));
    return this.parent ? Math.min(own, this.parent.remainingMs()) : own;
  }

  /**
   * 单次调用结束后的超额检查：token 已用超过上限，或已用时长超过上限（不检查步数，
   * 步数只在每轮开始时用 exhausted() 检查）。token 用严格大于：恰好用完预算的单次
   * 调用（如 executor 合法 finish 恰好耗尽）结果仍应被采信，耗尽判定由 exhausted()
   * 的等值检查负责（含 resume() 预扣恰好达上限的场景）。
   */
  overrun(): string | null {
    const { tokens, minutes } = this.limits;
    if (this.tokens > tokens) return `token 预算耗尽（${this.tokens}/${tokens}）`;
    if (minutes !== null && this.now() - this.startedAt > minutes * 60_000) return `时长预算耗尽（${minutes} 分钟）`;
    return this.parent?.overrun() ?? null;
  }

  /** 剩余步数、token、时长，均不为负；子账本同时受父账本约束。不限时时 ms 为 Infinity。 */
  remaining(): { steps: number; tokens: number; ms: number } {
    const own = { steps: Math.max(0, this.limits.steps - this.steps), tokens: Math.max(0, this.limits.tokens - this.tokens), ms: this.remainingMs() };
    if (!this.parent) return own;
    const up = this.parent.remaining();
    return { steps: Math.min(own.steps, up.steps), tokens: Math.min(own.tokens, up.tokens), ms: own.ms };
  }

  /** 派生子账本：上限取 cap 与剩余额度×share 的较小值，保证父代理留有收尾额度。父账本不限时且未指定 cap.minutes 时，子账本同样不限时。 */
  child(cap: Partial<BudgetLimits> = {}, share = 0.5): BudgetTracker {
    if (!(share > 0 && share <= 1)) throw new Error('子预算比例必须在 (0, 1] 内');
    const r = this.remaining();
    const derived = cap.minutes ?? (r.ms === Infinity ? null : (r.ms * share) / 60_000);
    const limits: BudgetLimits = {
      steps: Math.max(1, Math.min(cap.steps ?? Infinity, Math.floor(r.steps * share))),
      tokens: Math.max(1, Math.min(cap.tokens ?? Infinity, Math.floor(r.tokens * share))),
      minutes: derived !== null && Number.isFinite(derived) ? derived : null,
    };
    return new BudgetTracker(limits, this.now, this);
  }

  /** 从检查点恢复：预扣已消耗的 steps/tokens；时长从现在重新起算（时间不可转移），null 保持不限时。 */
  static resume(limits: BudgetLimits, snapshot: { steps: number; tokens: number }, now?: () => number, parent?: BudgetTracker): BudgetTracker {
    const tracker = new BudgetTracker(limits, now, parent);
    tracker.steps = Math.max(0, Math.floor(snapshot.steps));
    tracker.tokens = Math.max(0, Math.floor(snapshot.tokens));
    return tracker;
  }

  snapshot(): { steps: number; tokens: number; elapsedMs: number } {
    return { steps: this.steps, tokens: this.tokens, elapsedMs: this.now() - this.startedAt };
  }
}
```

- [ ] **Step 7: 运行测试确认通过**

Run: `pnpm vitest run packages/core/test/config-budget.test.ts packages/core/test/budget.test.ts packages/core/test/budget-child.test.ts`
Expected: PASS（含既有用例全部通过）。

- [ ] **Step 8: 全包回归 + typecheck**

Run: `pnpm vitest run packages/core && pnpm typecheck`
Expected: core 全部 PASS；typecheck 无错误。若 `packages/discovery/src/project-tools.ts:31` 等处报类型错误，按"剩余比例检查中 `Infinity` 参与比较结果自然为不停"处理（不改逻辑，只允许必要时放宽类型断言）。

- [ ] **Step 9: Commit**

```bash
git add packages/core/src/schema/config.ts packages/core/src/budget/budget.ts packages/core/test/config-budget.test.ts packages/core/test/budget.test.ts packages/core/test/budget-child.test.ts
git commit -m "feat(core): budget.minutes 支持显式 null 表示不限时" -m "Co-Authored-By: Claude Code <noreply@anthropic.com>"
```

---

### Task 2: agent 循环不限时不叠加 AbortSignal.timeout

**Files:**
- Modify: `packages/agent/src/loop.ts:232`（`boundedSignal`）
- Test: `packages/agent/test/loop.test.ts`（追加到"工具执行挂起且时长预算即将耗尽时判为 budget"用例所在 describe 内，紧跟其后）

**Interfaces:**
- Consumes: Task 1 的 `BudgetTracker.remainingMs()` 有限时返回数字、不限时返回 `Infinity`。
- Produces: `boundedSignal()` 在不限时时返回原 `abortSignal`（不创建 timeout）。行为契约：`minutes: null` 时已用时长再大也不会通过 timeout 中断模型调用与工具。

- [ ] **Step 1: 写失败测试**

在 `packages/agent/test/loop.test.ts` 的既有用例 `工具执行挂起且时长预算即将耗尽时判为 budget（而非一直挂起）`（约 613 行）之后、同一 describe 内追加：

```ts
    it('minutes 为 null 时不限时长：已用时长再大也不打断工具执行', async () => {
      const slow = defineTool({
        name: 'slow',
        category: 'browser',
        description: '执行一小段时间后完成；若收到中断信号则失败',
        input: z.object({}),
        execute: (_input, ctx) =>
          new Promise<string>((resolve, reject) => {
            ctx.signal.addEventListener('abort', () => reject(new Error('工具收到中断信号')), { once: true });
            setTimeout(() => resolve('ok'), 50);
          }),
      });
      // 已“用掉”100 分钟：旧实现会创建 timeout(Infinity)，被 Node 钳到 1ms 立即中止工具
      const budget = new BudgetTracker({ steps: 10, tokens: 1_000_000, minutes: null }, () => 60_000 * 100);
      const finish = { toolCalls: [{ name: 'finish', input: { answer: 'ok' } }] };
      const { options } = opts([{ toolCalls: [{ name: 'slow', input: {} }] }, finish], { tools: [slow], budget });
      const r = await runAgent(options);
      expect(r).toMatchObject({ status: 'done' });
    });
```

说明：`opts` 是该文件既有的 fixture 工厂（`loop.test.ts:31`）；`finish` 步骤形如 `{ toolCalls: [{ name: 'finish', input: { answer: 'ok' } }] }`，与 `task8-loop.test.ts:14` 一致。

- [ ] **Step 2: 运行测试确认失败**

Run: `pnpm vitest run packages/agent/test/loop.test.ts -t "不限时长"`
Expected: FAIL —— 工具被 timeout 立即中止，结果非 done（`status` 为 blocked/model-error 或类似）。

- [ ] **Step 3: 实现**

`packages/agent/src/loop.ts:232` 的 `boundedSignal` 替换为：

```ts
  // 不限时时不得创建 AbortSignal.timeout：延迟会被钳到 1ms 立即中止。
  const boundedSignal = () => {
    const remainingMs = budget.remainingMs();
    return Number.isFinite(remainingMs) ? AbortSignal.any([abortSignal, AbortSignal.timeout(remainingMs)]) : abortSignal;
  };
```

> 修正：实测 AbortSignal.timeout(Infinity) 直接抛 RangeError（非钳到 1ms）；实现注释已按实测改写，setTimeout 钳位说法仍成立（Task 3）。

`loop.ts:236` 的 `budget.remainingMs() === 0` 判断不动（`Infinity !== 0`）。

- [ ] **Step 4: 运行测试确认通过 + 全包回归**

Run: `pnpm vitest run packages/agent && pnpm typecheck`
Expected: agent 全部 PASS（含既有 `工具执行挂起且时长预算即将耗尽时判为 budget` 用例）；typecheck 无错误。

- [ ] **Step 5: Commit**

```bash
git add packages/agent/src/loop.ts packages/agent/test/loop.test.ts
git commit -m "fix(agent): minutes 为 null 时不创建 AbortSignal.timeout 死线" -m "Co-Authored-By: Claude Code <noreply@anthropic.com>"
```

---

### Task 3: runner 用例死线 timer 在不限时时跳过

**Files:**
- Modify: `packages/runner/src/run-case.ts:161`
- Test: `packages/runner/test/task9.test.ts`（追加在既有用例 `总deadline从健康检查开始贯穿真实transport，时长耗尽不调用模型`（约 386 行）之后）

**Interfaces:**
- Consumes: Task 1 的 `remainingMs()`；Task 1 后 `config.budget.perCase.minutes` 可为 `null`（YAML 写 `minutes: null`）。
- Produces: 行为契约——`minutes: null` 时不创建死线 timer，挂起的 transport/工具只能被外部 signal 中断，用例结果 `budget.exhausted === false`。

- [ ] **Step 1: 写失败测试**

在 `packages/runner/test/task9.test.ts` 的既有 deadline 用例（约 392 行结束）之后追加：

```ts
  it('minutes 为 null 时不设死线：挂起的 transport 只能被外部中断，不判预算耗尽', async () => {
    const { artifacts } = await setup(); const config = await artifacts.loadProjectConfig(); config.budget.perCase.minutes = null; await artifacts.writeYaml('config.yaml', config);
    const ac = new AbortController(); setTimeout(() => ac.abort(), 100);
    const model = scriptedModel([]);
    const r = await runSuite({ artifacts, signal: ac.signal, modelOptions: { factories: { openai: () => model } }, transport: async (_url, init) => new Promise((_resolve, reject) => { const signal = init.signal!; signal.addEventListener('abort', () => reject(new Error('已取消')), { once: true }); }) });
    expect(r.exitCode).toBe(2); expect(r.interrupted).toBe(true); expect(r.result?.status).toBe('BLOCKED');
    expect(r.result?.cases[0]?.budget.exhausted).toBe(false);
    expect(model.doGenerateCalls).toHaveLength(0);
  });
```

说明：对照用例（旧实现）中死线 timer 会立即 abort，结果为 `budget.exhausted === true`；外部中断走 `run-suite.ts:88-91` 的 `interrupted: !!options.signal?.aborted` 路径，`exitCode` 2。

- [ ] **Step 2: 运行测试确认失败**

Run: `pnpm vitest run packages/runner/test/task9.test.ts -t "不设死线"`
Expected: FAIL —— 死线 timer 用 `Math.ceil(Infinity)` 触发 setTimeout 钳位立即中止，`budget.exhausted` 为 true。

- [ ] **Step 3: 实现**

`packages/runner/src/run-case.ts:161` 替换为：

```ts
  // 不限时不创建死线：setTimeout 对 Infinity/超过 2^31-1 的延迟会钳到 1ms 立即触发。
  const remainingMs = budget.remainingMs();
  const timer = Number.isFinite(remainingMs) ? setTimeout(() => deadline.abort(), Math.ceil(remainingMs)) : undefined;
```

`finally` 里的 `clearTimeout(timer)`（`run-case.ts:211`）不动——`clearTimeout(undefined)` 合法。

- [ ] **Step 4: 运行测试确认通过 + 全包回归**

Run: `pnpm vitest run packages/runner && pnpm typecheck`
Expected: runner 全部 PASS（含既有 deadline 用例 `总deadline从健康检查开始贯穿真实transport，时长耗尽不调用模型`）；typecheck 无错误。

- [ ] **Step 5: Commit**

```bash
git add packages/runner/src/run-case.ts packages/runner/test/task9.test.ts
git commit -m "fix(runner): minutes 为 null 时不创建用例死线 timer" -m "Co-Authored-By: Claude Code <noreply@anthropic.com>"
```

---

### Task 4: 文档同步 + spec 修正 + 全量验证

**Files:**
- Modify: `docs/manual-integration.md:101-106`（config.yaml 示例及其后说明）
- Modify: `README.md`（`项目 .crosscheck/config.yaml 只负责预算、requirementsDocs 与默认环境，不能覆盖模型配置。` 所在段落）
- Modify: `CLAUDE.md`（"### 预算体系"小节）
- Modify: `docs/superpowers/specs/2026-11-29-budget-optional-minutes-design.md`（§4 的 HTML 一条）

**Interfaces:**
- Consumes: Task 1-3 已完成的行为。
- Produces: 无代码接口；文档与 spec 一致。

- [ ] **Step 1: manual-integration.md 更新示例与说明**

将 `docs/manual-integration.md:103-104` 的示例行改为：

```yaml
defaultEnvironment: local
budget:
  perCase: { steps: 30, tokens: 100000, minutes: 5 }  # minutes 可写 null 表示不限时
requirementsDocs: []
```

紧随该 YAML 代码块之后新增一段（沿用该文档的精确限界措辞风格）：

```markdown
预算的 `minutes` 可显式写 `null` 表示不限时；省略时仍使用默认值（`perCase` 10 分钟、`discovery` 15 分钟）。不限时只去掉时长上限，步数与 token 预算仍然生效；但挂起后不返回的模型调用或工具将失去硬截止保护，可能永久阻塞当前阶段，请仅在可控环境使用。
```

- [ ] **Step 2: README 补一句契约**

在 `README.md` 中定位句子 `项目 \`.crosscheck/config.yaml\` 只负责预算、\`requirementsDocs\` 与默认环境，不能覆盖模型配置。`，在同一句后追加：

```markdown
预算 `minutes` 可写 `null` 表示不限时（省略取默认值）；不限时时挂起后不返回的模型调用或工具失去硬截止保护，可能永久阻塞。
```

- [ ] **Step 3: CLAUDE.md 预算小节补一句**

在 `CLAUDE.md` 的 `### 预算体系` 小节末尾追加：

```markdown
`minutes` 可显式写 `null` 表示不限时（省略取默认值）；不限时 `remainingMs()` 返回 `Infinity`，消费点必须以 `Number.isFinite` 判断后再创建死线（`setTimeout`/`AbortSignal.timeout` 对 `Infinity` 会立即触发）。
```

- [ ] **Step 4: 修正 spec 的 HTML 条目**

`docs/superpowers/specs/2026-11-29-budget-optional-minutes-design.md` §4 中这一行：

```markdown
- `report/src/html.ts` 的预算展示：`minutes: null` 渲染为"不限"
```

替换为：

```markdown
- 报告 HTML 只展示已消耗用量（steps/tokens/elapsedMs），不展示 `limits.minutes`，无需改动（实现计划阶段修正：原设计此条有误）
```

- [ ] **Step 5: 全量验证**

Run: `pnpm test && pnpm typecheck && pnpm build`
Expected: 全部测试 PASS；typecheck 无错误；esbuild 构建成功且无测试/scripted 代码混入告警。

- [ ] **Step 6: Commit**

```bash
git add docs/manual-integration.md README.md CLAUDE.md docs/superpowers/specs/2026-11-29-budget-optional-minutes-design.md
git commit -m "docs: budget.minutes 支持 null 不限时的使用说明与代价提示" -m "Co-Authored-By: Claude Code <noreply@anthropic.com>"
```
