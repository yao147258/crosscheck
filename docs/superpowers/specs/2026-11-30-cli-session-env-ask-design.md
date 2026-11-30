# init 环境生成与会话内询问 设计说明

- 日期：2026-11-30
- 状态：待评审
- 背景：会话 fd1b2aea（诊断 `~/.crosscheck/init-diagnostics/fef6eb0c-*.jsonl`）暴露的 init 错误链与后续设计讨论

## 1. 背景与问题

一次 monorepo 项目的 init 暴露了三条独立问题：

1. **environments 为空 → guardrails 级联失败**。根因链：
   - `staticScanPlugin` 只读项目根目录固定 6 个文件，monorepo（`server/pom.xml`、`web/package.json` 均在子目录）对其产出 0 条 command/port/project 事实；
   - 探索模型登记了 51 page + 20 environment-variable，但 0 条 command/port——尽管笔记里有完整启动信息（提示词未把它作为硬性目标）；
   - `EnvironmentSchema` 要求 `healthcheck` 必填，模型"无法确定健康检查地址"时只能整份写空（all-or-nothing）；
   - guardrails 按环境 baseURL 生成 allowedHosts，environments 为空时只能正确地报告失败。
2. **脱敏误伤业务命名**。页面名 `admin_reset_password` 含子串 `password`，`redactor.value()` 按键名子串规则把整个页面对象替换为 `"[REDACTED]"`，整份 pages.yaml 校验失败丢弃。现有测试（`token_user`）表明这是"宁可误伤"的有意设计，但其误伤面（一个名字毁掉整份画像）不可接受。
3. **独立 CLI 与会话双形态**使交互式补全必须实现两套。用户裁定：保留 `run`/`report`/`impact` 无头子集，其余命令收归会话。

目标：

- environments 的事实来源改为以模型探索为主（删除静态扫描），探索阶段把启动命令/端口/环境变量名作为硬性登记目标；
- environments 仍无法生成时，在会话内 `/init` 执行中途以表单询问用户，答案注入后继续生成；
- 画像清洗不再因记录键名含敏感子串而整条删除；
- CLI 只保留无头子集，交互命令一律经会话。

## 2. 非目标

- 不改 `PROFILE_SCHEMAS`：`healthcheck` 仍必填，靠"healthcheck 写 baseURL"的约定松绑，schema 与执行层语义零变更。
- 不做通用问答框架：询问表单只服务 environments 补全，泛化留待真实需求。
- 不恢复子目录静态扫描；不改变事实的来源核验机制（`verifyFindings` 照旧，探索事实仍须真实文件行背书）。
- 不改审核门禁：用户输入生成的 environments 草稿仍需人工 `review profile` 确认。

## 3. 阶段一：CLI 裁剪

- 二进制入口（`packages/cli/src/args.ts` 与 main 分发）只接受：
  - 无参数 → 进入交互会话（现状不变）；
  - `run`、`report`、`impact` → 无头执行，退出码契约不变；
  - 其余命令 → 报错并提示进入会话使用 `/命令`。
- `cliMain` 内部分发**保留全部命令**：会话斜杠命令仍经 `cliMain`，测试继续直接驱动 `cliMain(argv)`，实现不重写。
- README 命令表拆分：`init`/`profile`/`reqs`/`plan`/`review` 移入会话命令描述；退出码章节按保留命令收敛。

## 4. 阶段二：删除静态扫描与探索强化

### 4.1 删除

- 删除 `packages/discovery/src/static-scan.ts`、`index.ts` 导出与 `static-scan.test.ts`。
- `profile.ts` 的 `discover` 调用只传 `openApiPlugin`；discover 插件框架保留。
- `DiscoveryFact` 联合类型移除 `project` 种类（失去唯一来源，生态信息非必需）；`describeFact`、合成步骤过滤同步清理。
- 受影响测试的 `plugin: 'static-scan'` fixture 改为中性标签。

### 4.2 探索提示强化（`EXPLORE_SYSTEM`）

- 启动命令（command）、端口（port）、环境变量名（environment-variable）从"可登记"升级为**硬性登记目标**：每个可启动子系统都应尝试登记。
- 笔记提到启动方式/端口时，必须去对应文件核实并以真实文件行登记——笔记仍是上下文，事实才是来源。
- 环境变量名事实弥补 `.env.example` 损失（本次运行探索已自发登记 20 条，证明可行）。

## 5. 阶段三：environments 松绑与会话内询问

### 5.1 合成松绑

- environments 步骤 hint 增加约定：无法确定专门健康检查端点时，`healthcheck` 写 `baseURL` 本身。baseURL 来自已核验事实，属约定推断而非虚构路径。

### 5.2 询问机制

- `SynthesizeProfileOptions` 新增 `onEnvironmentsMissing?: (candidates: string[]) => Promise<UserEnvironments | undefined>`：
  - 触发条件：environments 步骤产出空 `environments` 或该步骤失败；
  - `candidates`：CLI 从笔记与事实中提取的 URL/端口线索（`http(s)://` URL 与端口号），仅作表单快捷项；
  - 返回 `Array<{ name, baseURL, healthcheck? }>` 或 `undefined`（用户跳过）。
- 提供答案时**重跑 environments 步骤**：消息中附"以下信息由用户提供，可直接采用"数据块；重跑不写入也不回放检查点（用户输入属交互式一次性输入，不入指纹维度），其余步骤在新 environments 之上继续，交叉引用自然一致。
- `cliMain` 默认不提供回调 → 行为与现状完全一致（列出问题、退出码 2），测试与无头路径不受影响。
- 会话宿主注入：
  - `packages/cli/src/session.ts` 为 `/init` 构造 deps 时注入 `ask` 槽位（同 `deferReview` 模式）；
  - `runSession` options 新增 `registerAsk`，`SessionApp` 挂载时登记处理函数；
  - 处理函数把 TUI 切到全屏表单接管（复用 review 的接管模式），等待提交或取消后 resolve。

### 5.3 表单（tui 新组件）

- 字段：每个环境一行 **名称 + baseURL**；`healthcheck` 默认取 baseURL，可展开修改；候选 URL 以快捷项列出，支持自由输入；可增删环境行。
- `start`/`stop`/`reset` 不进表单：生成草稿后在 `review profile` 里补充，符合"草稿 + 人工确认"既有模型。
- 按键语义：Enter 提交；Esc = 跳过询问，init 按现状继续（生成其余画像、退出码 2）；Ctrl+C = 中断整个 init（沿用现有中断语义）。
- busy 状态增加"提问中"分支：按键路由到表单，转圈提示让位于表单。

### 5.4 安全语义

- 用户输入直接进入草稿，仍经 `review profile` 人工确认后才生效；确认门禁零改动。
- 表单输入不额外脱敏（用户给自己的草稿供自己确认），写入仍走 ArtifactStore。

## 6. 阶段四：画像脱敏误伤修复

- 画像清洗点（`profile.ts` 对 `existing` 与生成值的处理）改用画像专用清洗：字符串字段做文本脱敏（`sanitizeMultiline` 语义）+ 已知密钥精确匹配替换；**不再按对象键名子串整条删除**。
- 已知密钥来源：模型 API keys（现 `createEvidenceRedactor` 已携带）。记录键（页面/环境/角色名等）经已知密钥文本匹配后发生变化（即键名包含已知密钥）时剔除该条目——复用同一匹配器，避免名称夹带密钥逃逸，也杜绝 `admin_reset_password` 这类不含真实密钥的合法命名被误伤。
- `createRedactor` 全局语义不动（证据落盘等路径维持"宁可误伤"）；只改画像路径。
- 测试 `token_user` 用例改写为断言新行为；README 中画像脱敏相关措辞同步。

## 7. 契约与文档更新

- **README**：命令表与会话命令描述（`init`/`profile`/`reqs`/`plan`/`review` 移入会话；新增 `/init` 询问行为段：触发条件、表单内容、跳过与取消语义、草稿仍需人工确认）；删除静态扫描描述与代码示例中的 `staticScanPlugin`；扫描语义段去掉根目录 6 文件相关表述；`@crosscheck/discovery` 包描述更新。
- **CLAUDE.md**：discovery 描述去掉"静态扫描"；命令说明按新入口更新。
- 措辞风格保持 README 现有精确、限界式描述。

## 8. 测试计划

| 阶段 | 测试 |
|---|---|
| 一 | 入口分发测试（拒绝已删命令并提示会话用法）；保留命令回归 |
| 二 | 静态扫描测试删除；探索提示断言更新；合成步骤过滤不再含 `project`；fixture 标签清理 |
| 三 | fake ask 回调驱动 `cliMain`：提供答案 → environments 重跑含用户数据、guardrails 生成、退出 0；返回 undefined → 现状行为（退出 2）；检查点指纹含用户输入维度；TUI 表单渲染/提交/取消与 busy 按键路由测试 |
| 四 | 画像清洗新行为：合法业务名保留；名称精确等于已知密钥时剔除；文本字段脱敏仍生效 |

每阶段完成跑 `pnpm test` + `pnpm typecheck` + `pnpm build`。

## 9. 实施顺序

阶段一 → 二 → 三 → 四，每阶段独立可验证、独立提交。阶段三依赖阶段一（询问只需服务会话宿主）与阶段二（探索强化提高 environments 一次生成的成功率，询问是兜底）。
