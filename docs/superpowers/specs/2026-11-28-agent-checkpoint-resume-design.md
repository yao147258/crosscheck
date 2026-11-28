# Agent 循环断点续跑（检查点回放）设计

日期：2026-11-28
状态：已确认（用户批准）

## 背景与问题

`crosscheck init` 等命令的核心阶段（笔记生成、模型探索、画像合成）都是多轮 agent 循环（`runAgent`）。循环中途失败（模型错误、Ctrl+C、预算耗尽）时，已消耗的多轮工具调用成果全部作废，重跑只能从头开始。实测案例：init 笔记生成跑了 13 轮工具调用后，最后一条模型响应因 GLM 兼容端点缺少 `annotations` 字段被 SDK 拒绝，整个阶段作废，重跑需再花 13 轮。

`runAgent` 的 `AgentResult` 在 blocked 时已带回完整对话轨迹（`messages`，`loop.ts` 的 `info()`），目前调用方拿到后直接丢弃——续跑的落点已经存在，只是没有持久化。

对照 Claude Code `/init`：同样没有检查点机制，但它把已落盘的半成品作为下轮增量基线。本设计采用更彻底的轨迹回放方案。

## 目标与范围

init/profile/reqs/plan 的**顶层 agent 循环**中断后（`model-error` / `interrupted` / `budget`），重跑时从上次进度继续，不再从头开始。

**明确不做**：

- 子代理（delegates）内部循环不检查点，子代理工作重新执行（成本可控）
- runner 执行用例不做（有夹具事务语义，风险高，另行评估）
- 进程被硬杀（非优雅中断，runAgent 未正常返回）的场景——只有 runAgent 正常返回 blocked 时才有检查点可存

## 检查点内容与存储

- 位置：项目内 `.crosscheck/checkpoints/<checkpointId>.json`。checkpointId 由宿主指定，按阶段语义命名（如 `notes-extract`、`profile-explore`、`profile-synthesize`、`reqs-extract`、`plan-generate`）。写入模式沿用现有 0600 约定
- 内容：`{ version, time, checkpointId, stage, fingerprint, steps, budgetSnapshot, messages }`
  - `messages`：runAgent 返回的对话轨迹（`ModelMessage[]`，含全部工具结果；工具结果在工具边界已经过 clean 脱敏）
  - `budgetSnapshot`：`BudgetTracker.snapshot()`（steps/tokens/elapsedMs）
- 保存时机：runAgent 返回 `blocked('model-error' | 'interrupted' | 'budget')` 时保存
- **不保存**：`reported` / `invalid-output`——语义性终止（模型主动上报障碍、输出反复不合格），从头开始更可靠，回放反而会把失败语境带进新会话

## 严格失效（指纹）

checkpoint 续跑前校验 fingerprint，任一项变化即**丢弃检查点、从头开始**，并向日志说明失效原因：

1. **项目文件指纹**：登记文件清单 + 每文件内容 sha256。不只是路径清单——工具结果里嵌着当时的文件内容，内容变了旧轨迹就是错误证据，必须失效
2. `config.yaml` 字节
3. 模型候选引用列表（fallback 链变化 → 模型行为语境变化）
4. system prompt 文本哈希（prompt 内容变更 → 旧轨迹与新指令不一致，哈希即版本）

指纹由宿主在保存时计算、续跑时重算比对；哈希工具用 `@crosscheck/core` 的 `contentHash`。

## 续跑机制

- **runAgent 新增可选 `checkpoint` 钩子**：`{ save(entry): Promise<void>; clear(): Promise<void> }`，由宿主注入，agent 包不做任何 IO。runAgent 本体改动最小：blocked 且命中可保存原因时调 `save`，done 时调 `clear`
- **回放**：宿主加载存档，把存档 `messages` 作为 runAgent 的初始 `opts.messages`，末尾追加一条 user 消息：

  > 上次运行在第 N 轮因 <detail> 中断，从中断处继续；已有的工具结果仍适用，不必重复读取。

- **预算**：steps/tokens 按存档预扣（`BudgetTracker` 增加恢复入口，如 `BudgetTracker.resume(limits, snapshot)`），**时长重新起算**——时间不可转移
- **成本账**：回放历史作为 input tokens 计费并计入新预算；对比从头跑（重新读文件同样是 token），续跑严格更省
- ContextManager 对回放的长历史正常 prepare（必要时触发摘要压缩），历史长度计入窗口估算，无需特殊处理

## 生命周期

| 事件 | 动作 |
|------|------|
| 阶段成功完成（done） | 清除检查点。即使后续阶段失败，本阶段不重跑 |
| blocked 且可保存 | 保存检查点 |
| blocked 且不可保存（reported/invalid-output） | 不保存；已有旧检查点保留不动（下次先失效校验） |
| fingerprint 不匹配 | 清除，日志说明原因，从头开始 |
| 并发两次同命令同阶段 | 检查点 last-writer-wins，与现状一致；artifacts 完整性仍由 `unchangedApprovals` 等现有机制保护 |

不新增用户可见 flag：严格指纹失效已覆盖"环境变了必须从头"的场景；指纹匹配时续跑严格优于从头。

## 架构落点

- `@crosscheck/agent`：`RunAgentOptions` 增加可选 `checkpoint` 钩子；导出续跑消息构造helper。不做 IO
- `@crosscheck/core`：`BudgetTracker` 恢复入口；检查点记录的 zod schema（version/stage/fingerprint/messages 等字段校验）
- `@crosscheck/discovery`：`synthesizeNotes` / `exploreProject` / `synthesizeProfile` 选项透传可选 checkpoint 钩子
- `@crosscheck/cli`（及 reqs/plan 对应包）：各命令组装 fingerprint、提供基于 `.crosscheck/checkpoints/` 的 save/clear 实现、回放时追加续跑消息、预算预扣

## 测试要点

1. 保存/回放后成功提交：模拟多轮后模型错误 → 检查点落盘 → 重跑回放 → 模型不再重复已有工具调用 → finish 成功
2. 指纹失效：文件内容变化 / config 变化 / 模型引用变化 / prompt 版本变化，任一变化触发丢弃并从头
3. 预算预扣正确：续跑后总消耗 = 上次已耗 + 本次新增，且不超过新配置上限；时长从零起算
4. 续跑消息注入位置正确（在存档 messages 之后）
5. `reported` / `invalid-output` 不产生检查点
6. done 清除检查点；阶段 A 成功后阶段 B 失败，重跑时 A 不再执行
7. 检查点文件损坏（非法 JSON / 字段不合法）→ 视为失效，从头开始，不崩溃
