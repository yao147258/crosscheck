# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this is

Crosscheck 是一个面向已启动的可信测试项目的本地 AI 验收测试 CLI（浏览器/HTTP/可选 PostgreSQL）。核心设计：测试裁决独立于代码 —— 由人工确认的需求条款驱动，executor 与独立 reviewer 双模型判定，FAIL 是疑似 bug 待人工复核；人工通过 TUI 审核掌握最终确认权。

**`README.md` 不只是入门文档，它是产品行为与安全边界的契约**（退出码、自动确认条件、脱敏与扫描的边界、会话存储语义等都有精确约定）。修改任何影响这些行为的功能时，必须同步更新 README 对应段落，且措辞要与现有风格一致（精确、限界式描述，不夸大保证）。

## Commands

```powershell
pnpm install
pnpm test                # vitest run（全部测试）
pnpm vitest run packages/core/test/budget.test.ts   # 单个测试文件
pnpm vitest run -t "用例名片段"                      # 按名过滤
pnpm typecheck           # tsc -p tsconfig.json --noEmit
pnpm build               # node scripts/build.mjs（esbuild 打包 CLI 到 packages/cli/dist/index.js）
pnpm crosscheck -- <args>  # 运行构建产物
# 真实浏览器测试才需要：
pnpm --filter crosscheck exec playwright install chromium
$env:CROSSCHECK_REAL_BROWSER='1'; pnpm vitest run packages/cli/test/browser-e2e.test.ts --maxWorkers=1 --testTimeout=15000
```

测试文件位置固定为 `packages/*/test/**/*.test.ts`（见 `vitest.config.ts`），与 `src/` 平级。

## Architecture

pnpm workspace，12 个包，依赖方向：core/models/agent 等底层包绝不依赖 report/CLI。

- `@crosscheck/core` — zod schema、`.crosscheck` 工件存储（ArtifactStore：路径防护 + 临时文件原子写）、审核确认（Approvals，基于内容哈希——编辑文件即失效确认）、BudgetTracker、门禁、裁决共识
- `@crosscheck/models` — 用户级 `~/.crosscheck/config.yaml` 的 provider/角色解析（仅 openai/anthropic 两类 provider），重试与备用模型，用量账本
- `@crosscheck/agent` — `runAgent` 循环：工具授予、预算执行、结构化输出校验、检查点
- `@crosscheck/tools` — browser/http/db/auth/fixture/evidence 工具，含脱敏
- `@crosscheck/discovery` — 只读项目扫描：OpenAPI 插件、模型探索、笔记与画像合成
- `@crosscheck/requirements` / `planner` / `runner` / `report` — 条款提取 / 用例草稿 / 执行与双判 / 报告
- `crosscheck`（`packages/cli`）— 所有命令入口（`init`/`profile`/`reqs`/`plan`/`review`/`impact`/`run`/`report`）
- `@crosscheck/tui` — Ink 交互审核界面

主流程（交互会话内）：`/init → /reqs → /review clauses → /plan → /review cases → /run`；独立 CLI 仅保留 `run`/`report`/`impact` 无头子集。

### 预算体系

`packages/core/src/budget/budget.ts`：steps/tokens/minutes 三维。项目 `.crosscheck/config.yaml` 的 `budget.perCase`（默认 60 步/40 万 token/10 分钟）用于单用例执行；`budget.discovery`（默认 80 步/60 万 token/15 分钟）用于 init 笔记生成、模型探索与画像合成步骤（`packages/cli/src/profile.ts:110`）。init 写入的 `CONFIG_TEMPLATE` 两段均为 steps 10000、tokens/minutes 不限。`exhausted()` 是每轮检查，`overrun()` 是调用后检查（严格大于才判超额），agent 循环据此以 reason `budget` 阻断。`tokens` 与 `minutes` 可显式写 `null` 表示该项不设上限（省略取默认值）；不限时 `remainingMs()` 返回 `Infinity`、不限 token 时 `remaining().tokens` 返回 `Infinity`，消费点必须以 `Number.isFinite` 判断后再参与比例/死线运算（`setTimeout` 会钳到 1ms 立即触发；`AbortSignal.timeout` 直接抛 RangeError）。

### 阻断原因与检查点

`BlockReason = 'budget' | 'invalid-output' | 'reported' | 'interrupted' | 'model-error'`（`packages/agent/src/loop.ts:20`）。结构化输出连续 `maxInvalidOutputs`（默认 3）次不合格 → `invalid-output`。只有 `model-error`/`interrupted`/`budget` 保存检查点；`reported`/`invalid-output` 是语义性终止，不保存，重跑从头开始。

断点续跑：`CheckpointStore`（`packages/core/src/store/checkpoint.ts`）持久化完整模型对话到 `.crosscheck/checkpoints/`；CLI 侧 `packages/cli/src/checkpoint.ts` 计算阶段指纹（输入内容哈希：文件/配置/模型/系统提示/笔记等），恢复时任一维度变化即判检查点失效，从头开始，绝不回放过期证据。阶段 id：`notes-extract`、`profile-explore`、`profile-synthesize:<files>`。

### init 与画像

`init`（`packages/cli/src/init.ts`）= 写默认配置 → 生成笔记并 `auto` 自动确认 → `profileCommand` 生成七份画像（`PROFILE_FILES`：environments/auth/api-catalog/pages/data-model/fixtures/guardrails，写入 `.crosscheck/system/`）→ 仅 `api-catalog.yaml` 与 `pages.yaml` 在来源核验通过后可自动确认，其余五份始终需人工 `review profile` 确认 → 交叉校验与交接审核。

## Conventions

- **语言**：所有代码注释、日志与错误消息用简体中文；标识符用英文。字符串常量中的措辞常被测试断言（如 `时长预算耗尽（N 分钟）`），改动需同步改测试。
- **测试**：vitest 5。AI SDK 模型一律用脚本化替身 `@crosscheck/agent/testing`（`scripted-model`），真实浏览器测试才走 e2e 门禁。测试名用中文描述行为契约。
- **构建**：源码以 TS 形式被包间引用（exports 指向 `src/index.ts`），只有 CLI 经 esbuild 打包；生产 bundle 不得包含测试/scripted-model 代码（构建时断言）。
- **安全红线**：凭证与确认门禁不可绕过；写 `.crosscheck` 一律走 ArtifactStore；新增文件写入须考虑 0600/0700 权限与 Windows 语义（如文件名 `:` → `_`）。
