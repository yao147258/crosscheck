# impact 延期项修复设计（A1–A6，含 B2）

日期：2026-11-28
状态：已确认

来源：`docs/superpowers/2026-11-22-requirement-docs-deferred-items.md` 的 A1–A6（建议优先跟进项），并顺带处理 A2 指出的 B2。全部集中在 `impact` 一侧的展开与读取路径；评审时已判定不阻塞合并，本次集中修复。

- A2 修复范围经确认**包含 reqs 侧（B2）**，使两侧宿主错误口径一致。
- A5 经确认采用**磁盘大小写校正**方案，而非两侧严格报错。

## A1 — 磁盘列目录诊断缺失

位置：`packages/cli/src/impact/snapshot.ts`（当前侧 `createDiskDocLister(...)` 调用处）。

问题：磁盘列目录没有传 `onDiagnostic`，跳过符号链接、单目录超过 5000 条被截断、条目读取失败都不提示。截断时磁盘侧按 `opendir` 顺序截断，Git 侧不截断，第 5000 条之后的 `.md` 会被误报成 `deleted`。

方案：传入 `onDiagnostic`，把这些情况转成当前侧快照的诊断：

- 新增诊断码 `doc-dir-incomplete`，`file` 填正在展开的目录路径。
- `report.ts` 的 messages 表新增文案：`需求文档目录展开不完整，可能遗漏文件`。
- 任何诊断都会使 `complete=false`、`impact` 退出码 2，与现有"失败即关闭"风格一致。

## A2 — 磁盘 I/O 宿主故障被降级（含 B2）

位置：`packages/discovery/src/files.ts`；调用方 `packages/cli/src/impact/snapshot.ts` 展开处 catch、`packages/cli/src/reqs.ts` 展开处 catch。

问题：`createProjectReader.list` 对 EACCES 等宿主类 errno 错误抛普通 `Error`，`impact` 把它降级为"分析不完整"（退出码 2），而同一错误在 `readCurrent` 里是 `ImpactHostError`（退出码 3）。`reqs` 同样按退出码 2 处理（即 B2）。

方案：

- `files.ts` 新增 `ProjectHostError` 错误类。`list`/`readText` 中带 `code` 且不是 ENOENT 的 errno 错误（EACCES、EPERM、EIO 等）抛 `ProjectHostError`，不再吞成普通 `Error`；`realpath(projectRoot)` 失败同样归入宿主错误。`UnsafeProjectPathError` 与无 `code` 的参数类错误保持原语义。
- `snapshot.ts` 展开处的 catch 增加：`ProjectHostError` 上抛为 `ImpactHostError`（退出码 3）。
- `reqs.ts` 展开处的 catch 增加：`ProjectHostError` 直接重抛，由顶层按宿主错误退出 3。B2 随之划掉。

## A3 — 目录写错时没有任何提示

位置：`packages/cli/src/impact/snapshot.ts`（展开用了 `allowEmpty: true`）。

问题：把 `docs/` 写成 `dcos/`，既没有节点也没有诊断；显式文件写错有 `missing-document`，目录没有对应物。

方案：两侧各自的目录条目展开后，按规范化路径对比：某个目录条目在两侧都展开出 0 个文件时，在该侧快照各记一条诊断：

- 新增诊断码 `doc-dir-empty`，`file` 填目录路径。
- messages 表文案：`需求文档目录没有展开出任何文件，请检查路径`。
- 只在一侧登记且为空的目录不诊断——可能是新增的合法空目录，差异已由变更列表呈现。

## A4 — 需求范围变化提醒不覆盖笔记来源

位置：`packages/core/src/impact/analyze.ts:102`。

问题：只在 config 的 `requirementsDocs` 变化时提示"需求文档范围发生变化"。清单来自笔记时，改小节不触发该提醒（笔记本身的变更仍会列出）。

方案：在现有 config 变化判断之外，对每一侧检查该侧 config 的 `requirementsDocs` 是否为空；为空说明该侧清单来自笔记，此时若 `notes:project` 有变更，同样发出"需求文档范围发生变化，请复核条款范围。"建议。advisory 去重后只出现一条。

## A5 — Windows 目录大小写不一致

位置：`packages/cli/src/impact/snapshot.ts`（展开前）；问题根源涉及 `git.ts` 的字面 pathspec 与磁盘 lister 的行为差异。

问题：把 `docs/` 写成 `Docs/`：磁盘不区分大小写能列出，Git 的字面 pathspec 区分大小写，一个也找不到，所有文档被误报成 `added`。显式文件路径同样受影响。

方案：展开前增加大小写校正：

- 从仓库根开始逐段 `readdir`（按父目录缓存），大小写不敏感地匹配实际条目名，得到磁盘上的真实大小写；显式文件与目录路径都校正。
- 校正结果**两侧共用**（当前侧读磁盘、基线侧读 Git，都用校正后的路径）。
- 磁盘上找不到时保留原路径：显式文件随后报 `missing`，目录由 A3 兜底。
- 校正过程出错（如 readdir 宿主故障）静默保留原路径，后续展开/读取自然报出真实故障。
- 语义注记：若基线与磁盘的大小写本身不同（用户改过名），按 Git 大小写敏感语义报 added/deleted 是正确的。

## A6 — 100 个文件上限口径不一致

位置：`packages/cli/src/impact/snapshot.ts`（对每个条目单独调用展开）。

问题：`reqs` 按全部条目合计 100 个文件上限，`impact` 按每个条目单独算。配两个各 60 个文件的目录，`reqs` 报错，`impact` 照常接受。

方案：不改成单次合并调用（会丢失单条目错误粒度），改为**每侧共享计数器**：

- 侧内累计展开出的文件数（显式文件 + 目录展开结果），超过 100 时新增诊断码 `doc-file-limit`（`file` 填触发上限的条目路径）并停止该侧后续展开。
- messages 表文案：`需求文档超过 100 个文件上限`。
- 与 `reqs` 的全量合计口径一致。

## 收尾

- 更新 `docs/superpowers/2026-11-22-requirement-docs-deferred-items.md`：A1–A6 与 B2 移入"已处理"。
- 测试：每项修复配回归测试——目录截断产生诊断并使报告不完整、宿主错误上抛退出码 3（impact 与 reqs）、两侧空目录诊断、笔记来源的范围变化提醒、大小写校正（含找不到时保留原样）、单侧超过 100 个文件的诊断。
- 新诊断码同步登记进 `report.ts` messages 表；未知码在公开报告中已降级为 `analysis-gap`，不得依赖该降级。
