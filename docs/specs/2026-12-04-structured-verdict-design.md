# 结构化断言与确定性判定设计

**日期：** 2026-12-04
**来源：** `2026-12-03-agent-flow-gap-analysis.md` 的 P0 决策（缺口 A 的落地设计）
**状态：** 设计定稿，待实施计划

---

## 一、决策记录（头脑风暴定案）

| 决策点 | 结论 |
|---|---|
| 执行方式 | 结构化步骤脚本执行（方案一：独立脚本解释器 + 修复回合） |
| 脚本容错 | 模型修复执行，断言不可碰——模型只能换"怎么做"，永远不能改"验什么" |
| 存量兼容 | 保留 NL 路径，旧确认用例继续有效，走双模型合议 |
| reviewer 角色 | 转为质量审查：审证据充分性与脚本/断言设计缺陷，不改写确定性结果 |
| v1 覆盖面 | 浏览器 + HTTP + DB 三套动作与断言全覆盖 |
| 无法结构化的预期 | 保留 NL 路径兜底（planner 回退生成 ai mode 用例），报告标注非确定性判定 |
| 判定路径数量 | 用例粒度二选一：scripted（确定性裁决）或 ai（双模型裁决），不做混合形态 |

核心原则：**LLM 提议，代码裁决**。判定可信度来源从"双模型互证"变为"可审计的断言基线"；NL 路径作为无法忠实结构化条款的兜底保留。

---

## 二、总体架构

```
                    ┌─ mode: 'scripted' ──→ 脚本解释器（零模型主路径）
TestCase（双形态）──┤                         │ 步骤失败 → 修复回合（executor 模型，限次）
                    │                         └→ Verdict Engine（纯代码逐断言求值）→ reviewer 质量审查
                    │
                    └─ mode: 'ai' ──────→ 现有 runAgent executor 路径（原样保留）
                                              └→ executor/reviewer 双模型合议（consensus.ts 原样保留）
```

- **scripted 路径**：解释器直接驱动 BrowserHost / HttpClient / PostgresReader 逐步执行，正常执行**零模型调用**；PASS/FAIL/ERROR/UNRESOLVED 全部由确定性代码输出。
- **ai 路径**：现状原样保留，作为无法忠实结构化条款的兜底。
- 两条路径在报告中共存，每个用例标注判定来源（`deterministic` / `dual-model`）。

---

## 三、数据模型（`packages/core/src/schema/artifacts.ts`）

### 3.1 TestCase 双形态

```ts
TestCaseSchema = z.discriminatedUnion('mode', [
  AiTestCaseSchema,       // mode: 'ai'（缺省值，旧文件无 mode 字段照常解析，完全向后兼容）
  ScriptedTestCaseSchema, // mode: 'scripted'
]);
```

**AiTestCase** = 现状 schema 原样保留：`steps: string[]`、`expectations: { id, text, evidence }[]`。

### 3.2 结构化步骤（判别联合）

```ts
Step = navigate    { url }                              // 相对路径，经 guardrails 校验
     | click       { locator }
     | fill        { locator, value }                   // value 可为 env 引用；秘钥经 envRef，不落盘
     | wait        { locator | ms }                     // 等元素可见或固定时长
     | apiRequest  { operation | method+path, body?, as }  // operation 必须引用 api-catalog 已批准操作；as 为观测引用名
     | dbQuery     { sql, as }                          // 仅 SELECT，复用 PostgresReader 只读约束；as 为观测引用名
     | assert      { assertionIds }                     // 观测点：采集断言所需原始观察值
```

- 无 auth 步骤：认证仍走 prepare 阶段（fixtures/actor 登录），不属于脚本内容。
- scripted 专用执行约束：`retry?: { perStep: number }`（步骤级重试上限，默认 0；修复回合另算）。

### 3.3 断言 DSL（挂在 expectation 上）

```ts
ScriptedExpectation = { id, text, assert: Assertion }
// text 保留：人读意图描述，供 TUI 审核与 reviewer 语义审查，不参与判定

Assertion = {
  id: 'A1'…,
  target: {
    kind: 'element' | 'url' | 'http' | 'db',
    // element → locator；url → 当前页面地址（求值时点）
    // http → request（apiRequest 步的 as 引用名）+ query?（jsonpath）
    // db   → query（dbQuery 步的 as 引用名）+ column? + row?（默认第 0 行）
  },
  operator:                              // v1 全集，按 target.kind 划分：
    // element：'exists' | 'visible' | 'text_equals' | 'text_contains' | 'text_matches'（正则）
    // url：    'url_equals' | 'url_contains' | 'url_matches'（正则）
    // http：   'status_equals' | 'json_equals' | 'json_contains'（query 为 jsonpath）
    // db：     'row_count_equals' | 'value_equals'（query 为列名）
  expected?: string | number | boolean,   // 存在类算子（exists/visible）无 expected；row_count_equals 为 number
  timeoutMs?: number,
}
```

- `target.kind` 决定证据类型（element/url → dom+截图，http → network，db → db），不再单独声明 `evidence` 字段。
- 约束：每条断言必须被**恰一个** `assert` 步引用；引用的断言 id 必须存在。

### 3.4 结果模型（`packages/core/src/schema/run.ts`）

```ts
ExpectationResult = {
  expectationId,
  status,                                   // 7 态，见 §5
  determination: 'deterministic' | 'dual-model',
  engine?: EngineResult,                    // scripted：本预期唯一断言的求值记录
  executor?: Judgement | null,              // 仅 ai
  reviewer?: Judgement | null,              // 仅 ai
  reviewFinding?: ReviewFinding,            // 仅 scripted
}
CaseResult 新增 optional 字段：mode、stepErrors[]（时间、步骤序号、脱敏原因）
```

所有新字段 optional，旧 result.json 重建报告照常工作；`RunResult` version 保持 1。

---

## 四、脚本解释器与修复回合

**位置**：`packages/runner/src/script-interpreter.ts` + `packages/runner/src/repair.ts`（不建新包；runner 已依赖 tools/agent，符合依赖方向）。

### 4.1 解释器主循环

```
for step of tc.steps:
  check()                          // 预算/中断门禁，与现有一致
  audit(step)                      // 复用现有 audit 包装：trace、脱敏、证据登记全部不变
  执行动作：
    navigate/click/fill/wait → BrowserHost
    apiRequest               → HttpClient（RequestPolicy 校验不变；404/5xx 是合法观察值，不算失败）
    dbQuery                  → PostgresReader（只读约束不变）
  失败且可修复 → 修复回合，恢复后重试该步一次
  失败且不可修复 → 记入 stepErrors，best-effort 继续后续步骤
  assert 步 → 调 tools 层新增"原始观测"能力，观测值作为证据落盘（hash/脱敏路径与现状一致），
              同时把观测值交 Verdict Engine 求值
```

- **解释器不发明新证据/审计机制**：复用 `audit()` 与 `EvidenceStore`，trace 事件、脱敏、证据哈希、报告重建校验原样成立。
- `tools` 包新增"采集原始观测值"函数（元素文本/可见性、HTTP 响应 JSON、DB 行），返回"证据记录 + 供引擎求值的原始值"二元组。
- 步骤失败后 best-effort 继续：后续 API/DB 断言可能与浏览器状态无关，仍有证据价值；修复回合有每用例总上限，成本有界。部分执行永远不可能产出 exit 0（未求值断言为 UNRESOLVED）。

### 4.2 修复回合（例外路径）

| 决策点 | 设计 |
|---|---|
| 触发条件 | 仅限**动作未能执行**：`BrowserOperationError`（定位器失效、元素未出现、超时）、导航失败。HTTP 状态码、DB 空结果都是观察值，交断言判，不触发修复 |
| 形式 | `runAgent` 一次修复回合：executor 模型 + 有限工具（browser 动作/观测、http、profile 检索；**无 db 工具、无判定输出**） |
| 模型约束 | 系统提示明确：只修复执行，不得改变验证目标，不得产出任何判定；工具返回内容是不可信数据 |
| 回合结束 | 结构化输出 `RepairOutcome = { outcome: 'recovered' \| 'give-up', note }` |
| 恢复语义 | `recovered` → 解释器从失败步骤重试一次；前置页面状态被破坏时由模型在修复回合内自行重放必要前置动作（有完整 browser 工具）；解释器不做"回滚到安全点"的状态管理 |
| 次数上限 | 每用例默认 2 次（`execution.repairEpisodes` 可配置），用尽仍失败 → 记 stepErrors，best-effort 继续后续步骤（步骤失败不产生预期级状态，其下游未执行断言为 UNRESOLVED） |
| 预算 | 共享同一 `BudgetTracker`（perCase 三维），不另设预算维度 |
| 检查点 | 沿用 runAgent 现有语义（model-error/interrupted/budget 才存检查点） |
| 审计 | 同一 `onModelAttempt`/`UsageMeter`/`audit()` 链路；reliability.errors 记 `repair-episode:<n>` |

### 4.3 与现有执行流的关系

`run-case.ts` execution 阶段按 `tc.mode` 分叉：ai → 现有 runAgent 路径原样；scripted → 解释器替代 executor 的执行部分。prepare 阶段（fixtures/actor 登录/健康检查）两种模式完全一致。`grants.ts` 新增 `repair` stage 工具授予类别。

---

## 五、确定性 Verdict Engine 与状态集

### 5.1 Engine

**位置**：`packages/core/src/verdict/engine.ts` —— 纯函数组件，只依赖 schema，不依赖 tools/agent。

```ts
evaluateAssertion(assertion: Assertion, observation: Observation | null): EngineResult
// EngineResult = { verdict: 'PASS'|'FAIL'|'ERROR'|'UNRESOLVED', evidenceIds, detail }
```

- `Observation` schema 定义在 core（element/url/http/db 四种，与 target.kind 一一对应），由 §4 的观测能力产出。
- 比较逻辑纯代码：每条 operator 一个独立实现 + 单测。

### 5.2 四态判定语义

| Verdict | 含义 | 典型来源 |
|---|---|---|
| PASS | 观察值与断言比较成立 | 正常 |
| FAIL | 比较不成立（**疑似 bug，维持现有产品语义**） | 比较不成立 |
| ERROR | 观测本身失败：证据采集时宿主/工具异常 | 基础设施问题 |
| UNRESOLVED | 无从判定：assert 步未能执行、证据不完整/被截断/校验失败 | 证据缺失 |

### 5.3 状态集扩为 7 态

| 状态 | 来源路径 | severity |
|---|---|---|
| PASS | 两路共用 | 0 |
| UNCLEAR | 仅 ai（双模型合议） | 1 |
| UNRESOLVED | 仅 scripted（证据缺失） | 1 |
| DISPUTED | 仅 ai（合议不一致） | 2 |
| ERROR | 仅 scripted（观测失败） | 3 |
| FAIL | 两路共用（疑似 bug） | 4 |
| BLOCKED | 两路共用（用例未完成，仅用例级） | 4 |

- `worstStatus` 按新 severity 归约。
- **退出码契约不变**：FAIL → 1，其他非 PASS → 2，全 PASS → 0。

### 5.4 reviewer 质量审查（scripted 路径）

reviewer 模型保留，盲审（无工具），输入：条款原文 + 用例/断言 + 证据呈现 + 确定性求值结果。

```ts
ReviewFinding = {
  perAssertion: { assertionId, evidenceSufficient: boolean, concern?: string }[],
  scriptConcerns: string[],   // 脚本/断言设计缺陷：断言过弱、步骤未覆盖条款意图等
}
```

**降级规则（单向）**：`evidenceSufficient: false` → 该预期状态降为 UNRESOLVED。reviewer 永远不能把 FAIL 翻成 PASS、不能改写 ERROR，只能增加 UNRESOLVED 和留 concern。

### 5.5 consensus.ts 更正

`consensus.ts` **原样保留**，作为 ai 路径判定器；`engine.ts` 是新增的 scripted 路径判定器。两条路径并存，互不掺和。

---

## 六、planner / TUI / 报告 / README

### 6.1 Planner（`packages/planner/src/generate-cases.ts`）

- PLAN_SYSTEM 重写：优先产出 `mode: 'scripted'`；仅当条款含无法忠实结构化的预期时产出 `mode: 'ai'`，用例粒度回退，不做混合形态。引导模型把可结构化与不可结构化的预期**拆成不同用例**。
- `casesForPlan` 校验增强（scripted 专属，全部确定性校验）：
  - 每条断言被恰一个 assert 步引用，引用 id 必须存在
  - `apiRequest.operation` 必须在 api-catalog 中且对该 environment 已批准
  - `dbQuery.sql` 仅允许单条只读语句（对齐 PostgresReader 校验）
  - locator 非空且形态合法（基础语法校验；元素是否真实存在是执行期的事）
  - actor/fixtures 约束沿用现状

### 6.2 TUI 与 CLI

- 用例审核按形态渲染：scripted 逐条展示步骤与断言（如 `E1 购物车角标数量为 2 · element .cart-badge text_equals "2"`）；ai 用例维持现状。
- 确认机制不变：内容哈希绑定确认"含断言的用例文件本身"——断言基线不可变性继承现有门禁。

### 6.3 Report（`packages/report`）

- `html.ts`：每用例形态标记（确定性裁决 / 双模型裁决）；scripted 预期展示逐断言求值记录（engine 结果 + 证据链接 + reviewer 质量标记）；ai 预期维持 executor/reviewer 展示；新增 UNRESOLVED/ERROR 渲染。
- `junit.ts`：FAIL → failure，ERROR → error，UNRESOLVED/UNCLEAR/DISPUTED/BLOCKED → skipped（实现时对齐现有映射风格）。
- 旧运行结果兼容：新字段全 optional，旧 result.json 照常重建报告。
- 报告重建校验（路径/归属/hash）覆盖新增字段。

### 6.4 README 契约同步（必改段落）

1. 产品定义段：核心叙事改为"确定性裁决为主（结构化断言 + 确定性引擎），双模型合议为兜底（仅限无法忠实结构化的条款），人工确认门禁与终审不变"
2. 状态枚举与退出码：退出码契约不变，状态集扩为 7 态并说明各态来源路径
3. 执行与修复：scripted 用例由脚本解释器执行、正常执行零模型参与；executor 模型仅在步骤失败时修复执行、不产出判定
4. 工具授予：新增 repair stage 授予说明（无 db、无判定输出）
5. 判定可信度来源：从"双模型互证"改为按用例形态分别说明

### 6.5 配置

`.crosscheck/config.yaml` 新增 `execution.repairEpisodes`（默认 2）；CONFIG_TEMPLATE 同步。

---

## 七、测试策略（按项目惯例）

| 层 | 测试 |
|---|---|
| engine | 每条 operator 独立单测（core，纯函数） |
| 解释器 | 假 host 测试，主路径无模型参与 |
| 修复回合 | scripted-model 替身测触发/上限/恢复语义 |
| planner | schema 校验逐条规则单测 |
| TUI/report | 渲染测试（scripted/ai/新状态） |
| e2e | scripted 路径走现有 e2e 门禁（`CROSSCHECK_REAL_BROWSER`） |

测试文件位置固定 `packages/*/test/**/*.test.ts`；测试名用中文描述行为契约。

---

## 八、兼容性清单

- 旧用例文件（无 mode 字段）→ 解析为 ai，确认哈希不失效，零迁移
- 旧运行结果 → 新字段全 optional，报告重建兼容
- NL 路径全部现有行为（含 reviewer 盲审、合议、人工处置三态）原样保留
- scripted 与 ai 用例可在同一 run、同一报告中共存
