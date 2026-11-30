# 第二阶段：会话持久化与恢复实施计划

> **执行要求：** 使用 `superpowers:subagent-driven-development` 或 `superpowers:executing-plans` 逐项实施，采用红灯、绿灯和回归验证。没有单独授权时不提交、不合并、不推送。

**目标：** 交互会话默认新建，可列出并恢复同项目聊天及命令历史，沿用用量 ID，无重放。

**架构：** CLI 管理存储、标识和脱敏；TUI 管理操作生命周期和界面。开始与结束分别追加不可变记录；同一个结束记录提交界面输出与有效上下文增量。跨进程用独占版本提交防止覆盖，恢复只读取。

**技术栈：** Node.js 文件系统、TypeScript、Ink、Vitest。

**设计：** `docs/superpowers/specs/2026-11-25-session-usage-context-design.md` 第 16–30 行及对应验收项。

## 约束

- 复用用量同一 `realpath` 项目键，保留实际大小写；不能定位时不退回猜测的键。
- 不执行历史命令、不调用模型、不自动恢复中断测试；不改 `run --resume`。
- 保持最近 20 条、当前系统提示词及工具和审核边界；不引入项目快照和自动压缩。
- 默认启动新会话；`/clear` 不删历史或用量；恢复前后发送同一份规范化上下文。
- 项目目录权限尽量限制；脱敏不保证覆盖未知秘密，明确 Windows ACL 以及诊断日志的独立性。

## Task 1: 版本化存储与冲突检测

**文件：** 新增 `packages/cli/src/session-store.ts`、`packages/cli/test/session-store.test.ts`。

- [x] 先写临时目录测试：`expect(await store.list()).toEqual([])`；保存成功聊天和失败命令后重开，验证只从成功聊天重建模型上下文；同 revision 并发提交仅一个成功；另一项目加载同 ID 失败；临时尾文件及损坏版本显示诊断，保留有效前缀；含中文和 emoji 的最终输出按 UTF-8 截断。
- [x] 运行 `pnpm exec vitest run packages/cli/test/session-store.test.ts` 验证红灯。
- [x] 实现 `SessionStore(project, home?)`，提供 `load(id)`、`list()` 和 `append(id, revision, entry)`。目录为 `path.join(path.dirname((await projectUsageLocation(project, home)).directory), 'sessions', id)`。限定 UUID；记录携带版本、会话 ID、项目键、连续 revision、ISO 时间和显式字段。记录为开始或完成：开始保存类型和输入；完成引用对应开始版本，保存成功／失败／中断状态及最终输出；仅成功聊天附助手上下文。读取逐条校验身份、时间、类型、状态和关联；损坏后不应用后续记录并提示，标记只读；忽略暂存文件作为数据但提示异常残留。未完成操作显示中断／未完成，不加模型上下文。
- [x] 以同目录 `open(tmp, 'wx', 0o600)`、`writeFile`、`sync`、`close`、`link(tmp, revisionPath)` 提交，`link` 的 `EEXIST` 变成版本冲突；临时名随机，`finally` 尝试清理；不使用可覆盖目标的 `rename`。新建目录 `0o700`，无法使用硬链接时报错，不降级为覆盖。历史输出按明确 UTF-8 上限（64 KiB）截断并附标记，有效聊天正文独立保存，不截断模型消息。列表按更新时间排序，仅显示首条规范化输入的限长单行预览；对损坏目录输出诊断，不能伪装成无历史。
- [x] 重跑存储测试与 `pnpm typecheck`。

## Task 2: 生命周期、命令与脱敏

**文件：** 修改 `packages/tui/src/session.tsx`、`packages/cli/src/session.ts`、`packages/cli/src/args.ts`；按需新增 `packages/tui/src/session-history.ts`；扩展 `packages/tui/test/session.test.tsx`、`packages/cli/test/session.test.ts`。

- [x] 先写夹具测试：`/sessions` 输出项目内 ID，`/resume UUID` 切回原 ID 和历史且无模型调用；下一条调用的 `history` 等于离开前成功消息，失败输入及命令输出不出现；`/clear` 后旧记录仍在；存储失败不伪造回复、不污染已保存上下文；后台收尾未完不能退出；记录审核退出状态、不重放审核。
- [x] 定向运行 `pnpm exec vitest run --maxWorkers=2 packages/cli/test/session.test.ts packages/tui/test/session.test.tsx`，验证新增断言先失败。
- [x] 增加可选 TUI 持久化接口，保留既有测试与宿主兼容性。普通操作先保存开始，保存成功才调用模型或命令；结束记录在业务结果确定后写，之后更新有效聊天。明示落盘失败或冲突，不重试业务。审核操作的结束在回到聊天时保存，期间仍独占操作；外部退出等收尾。控制操作 `/resume`、`/clear`、`/exit` 不写入目标历史；列表与其他普通斜杠命令保存最终状态和输出，进度不逐条保存。恢复成功时一次替换界面、模型历史、ID 和版本，再刷新页头；失败或取消保留当前会话。无参数 `/resume` 显示可选 ID 和 `用法：/resume <UUID>`；不默认选最近。
- [x] CLI 在持久化开始前用现有 evidence redactor 规范化入库输入和输出，识别可用配置 provider 密钥；模型发送与后续纯聊天历史使用已规范化字符串，不按恢复时配置二次处理历史。命令执行继续使用原参数（脱敏仅作用于显示存档）。对终端预览使用单行转义，不把历史正文拼成可执行命令。更新帮助与补全，保留 `/usage` 的 ID 语义。
- [x] 重跑 CLI/TUI 定向测试与 `pnpm typecheck`。

## Task 3: 文档与整体验收

**文件：** `README.md`、`packages/cli/README.md` 和必要的集成测试。

- [x] 文档写明 `/sessions`、`/resume <UUID>`、`/clear`、存储路径、脱敏和权限限制、命令及诊断日志行为、并发或损坏时的可见诊断。
- [x] 以脚本模型或模拟 fetch 验证跨会话保留 ID 和上下文；确保恢复无额外模型尝试且用量归原会话。
- [x] 运行 `pnpm exec vitest run --maxWorkers=2 && pnpm typecheck && pnpm build && git diff --check`，如实报告跳过、失败及未验证真实 provider。
