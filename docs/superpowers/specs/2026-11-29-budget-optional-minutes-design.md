# budget.minutes 支持显式 null（不限时）设计

日期：2026-11-29
状态：已确认（用户批准）

## 背景与问题

`crosscheck init` 的画像合成步骤复用 `budget.perCase`（`packages/cli/src/profile.ts:100`），默认 10 分钟。实测中 `api-catalog.yaml`、`pages.yaml` 合成因时长预算耗尽而失败（`时长预算耗尽（10 分钟）`）。用户希望可以完全去掉时间限制。

时间预算在当前实现中承担两个角色：

1. 正常限速：与步数、token 并列的三维预算（`packages/core/src/budget/budget.ts` 的 `exhausted()` / `overrun()`）
2. 挂起保护：`runner/run-case.ts:161` 用 `budget.remainingMs()` 设 `setTimeout` 硬截止；`agent/loop.ts:232` 用 `AbortSignal.timeout(budget.remainingMs())` 中断挂起的模型调用与工具（`loop.test.ts` 有"工具执行挂起且时长预算即将耗尽时判为 budget（而非一直挂起）"的专门测试）

直接删除时间预算会同时移除挂起保护，因此本设计把 `minutes` 改为可选：**显式 `minutes: null` 表示不限时**，时间预算机制本身保留。

## 目标与范围

项目 `.crosscheck/config.yaml` 与用户级配置中，`budget.perCase.minutes` 与 `budget.discovery.minutes` 均可写 `null`，语义为不限时。

**明确不做**：

- 不改变省略 `minutes` 时的默认值（perCase 10 分钟、discovery 15 分钟）——依赖 schema 默认值的既有项目行为不变，安全网不会被静默关闭
- 不新增画像合成独立预算档（另行评估）
- CONFIG_TEMPLATE（`packages/cli/src/init.ts:21`）不变，`init` 写出的默认配置仍带 `minutes: 10`

## 已知取舍（用户已确认接受）

不限时场景下，一个挂起的模型调用或工具调用会永久阻塞本阶段：步数/token 预算只能在工具正常返回后止损，没有任何机制能中断一个不返回的调用。文档须明确写出这一代价。

## 设计

### 1. Schema（`packages/core/src/schema/config.ts`）

`BudgetLimitsSchema.minutes` 改为 `z.number().positive().nullish().default(10)`：

- 显式 `minutes: null` → 不限时
- 省略 → 仍取默认值 10（discovery 15）
- 解析后类型变为 `minutes: number | null`

### 2. `BudgetTracker`（`packages/core/src/budget/budget.ts`）

不限时统一用 `null` 表示，内部不出现第三种"无限"表示：

- `exhausted()` / `overrun()`：`minutes == null` 时跳过时长检查，其余维度不变
- `remainingMs()`：不限时返回 `Infinity`；`Math.min` 与父账本自然合流（父账本有限时子账本仍受父约束）
- `remaining()`：`ms` 可为 `Infinity`
- `child()`：父账本不限时且未传 `cap.minutes` 时，子账本 `minutes` 为 `null`；计算结果为非有限值时统一归一化为 `null`
- `resume()`：不变（时长本就从当前时刻重新起算，`null` 保持不限时）

### 3. 消费点

- `runner/run-case.ts:161`：`setTimeout` 死线仅在 `Number.isFinite(budget.remainingMs())` 时创建。必须跳过——Node 的 `setTimeout` 对 `Infinity` / 超过 2^31-1 的延迟会立即触发，等于瞬间中断
- `agent/loop.ts:232`：`boundedSignal` 仅在 `remainingMs()` 有限时叠加 `AbortSignal.timeout`，不限时直接用原 signal（`AbortSignal.timeout(Infinity)` 直接抛 RangeError（实测））
- `agent/loop.ts:236`：`remainingMs() === 0` 判断不变（`Infinity !== 0`）
- `discovery/project-tools.ts:31`：剩余比例检查中 `Infinity` 参与比较结果自然为"不停"，无需改动

### 4. 持久化与展示

- `CaseBudgetSchema.limits`（`packages/core/src/schema/run.ts:30`）复用 `BudgetLimitsSchema`，自动接受 `null`；旧快照（数字）照常解析，新旧双向兼容。运行快照持久化并离线重验，此兼容是硬要求
- 报告 HTML 只展示已消耗用量（steps/tokens/elapsedMs），不展示 `limits.minutes`，无需改动（实现计划阶段修正：原设计此条有误）
- 检查点 `budgetSnapshot` 只含 steps/tokens/elapsedMs（`packages/core/src/store/checkpoint.ts:14`），不涉及 minutes，无需改动

### 5. 文档

- README 预算说明段落补 `minutes: null` 语义，并明确写出挂起保护失效的代价
- `docs/manual-integration.md` 的配置格式说明同步
- CLAUDE.md 预算小节补一句

### 6. 测试

- `packages/core/test/budget.test.ts`：null 下 `exhausted()` 不因时长耗尽、`overrun()` 同、`remainingMs()` 为 Infinity、`child()` 从不限时父账本派生（null / cap 有限两种）、`resume()` 保持不限时
- `packages/core/test/config-budget.test.ts`：`minutes: null` 解析为 null；省略仍为默认 10 / 15
- `packages/agent/test/`：不限时 + 挂起工具不再被 timeout 打断（对比现有"时长预算即将耗尽判为 budget"测试）
- `packages/runner/test/`：不限时不创建死线 timer（挂起工具只能靠外部 signal 中断）
- `packages/runner/test/`：`minutes: null` 的快照经 CaseResultSchema 落盘-重验回路可解析（报告 HTML 不展示 limits.minutes，无需渲染改动）
- 旧快照回归：既有测试用例（数字 minutes）全部保持通过
