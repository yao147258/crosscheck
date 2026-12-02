# 会话 TUI 流式渲染改造实现计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 把会话 TUI 从"全屏视口 + 自绘滚动条"改为 Claude Code 式流式渲染：已完成内容经 ink `<Static>` 流入终端回滚缓冲区（原生滚动条翻看），底部只保留活跃区，`/btw` 改为整屏面板，Ctrl+O 打开转录面板，`/clear` 与 `/resume` 真清屏。

**Architecture:** 静态流（append-only 的 `StreamItem[]` 经 `<Static>` 一次性打印）+ 动态帧（活跃区或整屏面板二选一）。面板打开期间主对话提交排队，关闭时一次性刷入。清屏通过 `useStdout().write` 写 `CSI 2J + CSI 3J + CSI H` 并重挂 `<Static>`（换 `key` 重置其内部已渲染索引，ink 7.1.1 已核实该行为）。

**Tech Stack:** ink 7.1.1（Static/useStdout/useCursor/useBoxMetrics）、react 19、vitest 5、ink-testing-library 4。

**Spec:** `docs/superpowers/specs/2026-12-02-session-streaming-render-design.md`

## Global Constraints

- 所有代码注释、测试名、错误消息用简体中文；标识符英文。
- 除 `/clear`、`/resume` 的清屏转义序列外，所有输出必须经 ink 渲染；不得绕过帧机制直接写 stdout。
- Windows 约束：输入框与提示区不写终端最后一列（活跃区宽度 `columns - 1`）；静态流可占满整宽。
- 旁支内容绝不写入静态流/终端缓冲区（只在面板动态帧渲染）。
- 静态流 append-only：条目一旦提交不可修改、不随窗口 resize 重排。
- 提交/commit 信息以 `feat(tui):` / `test(tui):` / `docs:` 开头，末尾加 `Co-Authored-By: Claude Code <noreply@anthropic.com>`。
- 每个任务结束跑 `pnpm vitest run packages/tui/test/session.test.tsx packages/tui/test/session-btw.test.tsx` 与 `pnpm typecheck`；Task 4 跑全量。

**关键实现事实（已核实）：**

- ink 7.1.1 `build/components/Static.js`：内部 `useState(0)` 记录已渲染条目数；**换 `key` 重挂载会重置索引，把当前 `items` 全部作为新静态输出打印**。`build/ink.js` 的 `handleStaticChange` 会在 Static 身份变化时清空 `fullStaticOutput`（debug 模式下 lastFrame 因此不再重放旧静态内容）。
- `ink-testing-library` 的 `render` 以 `debug: true` 运行：`lastFrame` = `fullStaticOutput + 当前帧`。因此"面板打开时主内容不可见"这类**屏幕级断言必须用 `renderInteractive` + `terminalSnapshot`**（helpers 已提供），不能用在 debug 渲染上。
- README 第 37 行（会话输入与滚动描述）、第 49 行（旁支提问整段）、第 88 行（"会话页头显示当前会话的累计用量"）是行为契约，必须与代码同步修改。

---

### Task 1: 主对话流式渲染核心改造（含 /btw 面板）

**Files:**
- Modify: `packages/tui/src/session.tsx`（核心重写）
- Modify: `packages/tui/src/header.tsx`（SessionHeader 去掉 busy/usage 动态属性）
- Modify: `packages/cli/src/session.ts:699-700`（删除 mouseTracking 实现）
- Test: `packages/tui/test/session.test.tsx`、`packages/tui/test/session-btw.test.tsx`、`packages/tui/test/session-restart.test.tsx`
- Modify: `README.md:37,49,88`

**Interfaces:**
- Consumes: 现有 `RunSessionOptions`（本任务删除其中的 `mouseTracking`）、`SessionHeader`、`SPINNER_FRAMES`、`useBoxMetrics`。
- Produces: `StreamItem` 类型（`{ kind: 'header' } | { kind: 'message'; role: 'user'|'assistant'; content: string; reportLines?: Array<{text:string;truncate:boolean}> } | { kind: 'tool'; name: string; category: ToolCallCategory; summary: string; ok: boolean }`）、`Panel` 类型（`{ kind: 'btw' } | { kind: 'transcript' }`，Task 2 消费）、`commit(item)`/`closePanel()`/`clearScreen(items)`（Task 3 消费）内部函数。

- [ ] **Step 1: 删除过时测试**

从 `packages/tui/test/session.test.tsx` 删除以下 7 个测试（滚动/滚动条/鼠标/翻页，行号为当前文件参考）：
- `PageUp/PageDown 按屏翻看历史并限制在边界内`（122）
- `鼠标滚轮翻看历史且不写入输入框`（153）
- `点击滚动条轨道跳转到对应位置`（166）
- `拖动滚动条滑块跟随鼠标移动，释放后停止`（178）
- `拖动滑块移出消息视口时收敛到边界`（196）
- `翻看历史后提交新消息回到最新内容`（229）
- `内容超出视口时右侧显示滚动条，未超出时不显示`（240）

从同一文件删除工具折叠相关的 3 个测试：`Ctrl+O 展开全部工具条目，再次按下收起`（1914）、`展开状态在下一次操作之间保持`（1933）。同时删除 `packages/tui/test/session.test.tsx`、`packages/tui/test/session-btw.test.tsx`、`packages/tui/test/session-restart.test.tsx` 中所有 `mouseTracking: undefined` 展开（session.test.tsx 多处、session-btw.test.tsx 5 处、session-restart.test.tsx 1 处）。

- [ ] **Step 2: 适配与新写测试（RED）**

2a. 替换 `长回复超出终端高度时仍显示最新内容和底部输入区`（103）为：

```tsx
it('长回复全部流入终端缓冲区，输入区保持在底部', async () => {
  const ui = render(<SessionApp options={longReply(30)} />);
  Object.defineProperty(ui.stdout, 'rows', { value: 8, configurable: true });
  ui.stdout.emit('resize');
  ui.stdin.write('你好'); ui.stdin.write(KEYS.enter);
  await waitFor(() => frame(ui).includes('回复行29'));
  // 流式模型：全部回复都进入缓冲区，不再内部截断。
  expect(frame(ui)).toContain('回复行0');
  const lines = frame(ui).split('\n');
  expect(lines.at(-2)).toContain('>');
  expect(lines.at(-1)).toContain('─');
});
```

2b. 替换 `宽终端启动时展示 ASCII 标识，窄终端降级为简洁名称`（43）为（头部入流后不随宽度重排）：

```tsx
it('宽终端启动时展示 ASCII 标识，头部入流后不随宽度重排', async () => {
  const options: RunSessionOptions = { ...noUsage,info: { version: '1.2.3', models: undefined }, tokenize: text => [text], runSlashCommand: async () => ({ kind: 'exit' }), resolveReview: async () => { throw new Error('unused'); }, chatReply: async () => '' };
  const ui = render(<SessionApp options={options} />);
  Object.defineProperty(ui.stdout, 'columns', { value: 100, configurable: true });
  ui.stdout.emit('resize');
  await waitFor(() => frame(ui).includes('  ____ ____   ___  ____ ____   ____ _   _ _____ ____ _  __'));
  Object.defineProperty(ui.stdout, 'columns', { value: 24, configurable: true });
  ui.stdout.emit('resize');
  await new Promise((resolve) => setTimeout(resolve, 100));
  // 静态流不可回改：缩窄终端不重排头部。
  expect(frame(ui)).toContain('  ____ ____   ___  ____ ____   ____ _   _ _____ ____ _  __');
  expect(frame(ui)).toContain('AI Agent Command Line Client');
});
```

2c. 测试 `短对话输入区紧随消息并响应高度变化`（71）：删除 `expect(lines.findIndex(line => line.includes('>'))).toBeLessThan(11);` 这一行（活跃区不再钉在屏幕底部，而是紧随内容——Claude Code 行为）。其余断言保持。

2d. 测试 `执行中实时显示模型与工具提示，并允许翻看历史`（209）：改名为 `执行中实时显示模型与工具提示，结束后清空提示`，断言不变。

2e. 替换 4 个工具条目测试（1866/1882/1895/1951）：

```tsx
it('工具调用执行中实时显示分类图标，结束后单行入流', async () => {
  const gate = deferred<void>();
  const ui = render(<SessionApp options={toolOptions(async (_tokens, _signal, onProgress) => {
    onProgress?.toolCall?.({ phase: 'start', name: 'http_request', category: 'http', summary: 'method=GET, path=/api/items', ok: false });
    await gate.promise;
    onProgress?.toolCall?.({ phase: 'end', name: 'http_request', category: 'http', summary: 'method=GET, path=/api/items', ok: true });
    return { kind: 'log', code: 0, lines: ['完成'] };
  })} />);
  ui.stdin.write('/status'); ui.stdin.write(KEYS.enter);
  await waitFor(() => frame(ui).includes('⏺ ⇄ http_request method=GET, path=/api/items'));
  gate.resolve();
  // 结束后条目以灰色单行永久流入缓冲区；执行提示行清空。
  await waitFor(() => frame(ui).includes('退出码 0') && !frame(ui).includes('⏺ ⇄ http_request'));
  expect(frame(ui)).toContain('✓ ⇄ http_request method=GET, path=/api/items');
  expect(frame(ui)).not.toContain('已折叠');
});

it('工具执行失败以 ✗ 单行入流', async () => {
  const ui = render(<SessionApp options={toolOptions(async (_tokens, _signal, onProgress) => {
    onProgress?.toolCall?.({ phase: 'start', name: 'browser_action', category: 'browser', summary: 'action=click, selector=#btn', ok: false });
    onProgress?.toolCall?.({ phase: 'end', name: 'browser_action', category: 'browser', summary: 'action=click, selector=#btn', ok: false });
    return { kind: 'log', code: 1, lines: [] };
  })} />);
  ui.stdin.write('/status'); ui.stdin.write(KEYS.enter);
  await waitFor(() => frame(ui).includes('退出码 1'));
  expect(frame(ui)).toContain('✗ ▣ browser_action action=click, selector=#btn');
});

it('多个工具调用按完成顺序入流，执行中同时显示运行中条目', async () => {
  const ui = render(<SessionApp options={toolOptions(async (_tokens, _signal, onProgress) => {
    onProgress?.toolCall?.({ phase: 'start', name: 'http_request', category: 'http', summary: 'a=1', ok: false });
    onProgress?.toolCall?.({ phase: 'end', name: 'http_request', category: 'http', summary: 'a=1', ok: true });
    onProgress?.toolCall?.({ phase: 'start', name: 'db_query', category: 'db', summary: 'query=users', ok: false });
    return { kind: 'log', code: 0, lines: [] };
  })} />);
  ui.stdin.write('/status'); ui.stdin.write(KEYS.enter);
  await waitFor(() => frame(ui).includes('⏺ ▤ db_query query=users') && frame(ui).includes('✓ ⇄ http_request a=1'));
  const lines = frame(ui).split('\n');
  expect(lines.findIndex(line => line.includes('✓ ⇄ http_request'))).toBeLessThan(lines.findIndex(line => line.includes('⏺ ▤ db_query')));
});
```

`不同分类的工具显示对应图标`（1951）改为：删除末尾 `ui.stdin.write('\u000f');` 与"已折叠"等待行，直接对每个工具 `await waitFor(() => frame(ui).includes(`✓ ${icon} ${name}`));`，工具数据与断言不变。

2f. 在 `session-btw.test.tsx` 适配 3 个"主内容不可见"断言（debug 渲染下静态流始终在 lastFrame，屏幕级断言改用快照）：
- 测试 `执行中可编辑输入框并输入 /btw 并发提问，主操作不中断且随后正常完成`（45）：把 `expect(frame(ui)).not.toContain('主问题');` 改为 `expect(frame(ui)).toContain('后台更新等待中');`。
- 测试 `旁支请求进行中 Esc 只退出视图，请求继续完成后可回看`（96）：删除 `expect(frame(ui)).not.toContain('主回答');`。
- 测试 `旁支视图只显示旁支问答，Esc 返回后恢复主对话`（68）：`expect(frame(ui)).toContain('Esc 返回主对话')` 改为 `expect(frame(ui)).toContain('Esc 关闭')`。
- 测试 `旁支问答不写入会话存档…`（219）行 244：`waitFor(() => !frame(ui).includes('Esc 返回主对话'))` 改为 `waitFor(() => !frame(ui).includes('后台更新等待中'))`。

2g. 在 `session-btw.test.tsx` 顶部导入 `import { renderInteractive, terminalSnapshot } from './helpers';`（保留现有导入），并新增两个测试：

```tsx
it('旁支面板整屏覆盖主对话，Esc 关闭后不再显示旁支内容', async () => {
  const btwReply = vi.fn(async () => '旁支回答');
  const ui = renderInteractive(<SessionApp options={options({ btwReply })} />);
  try {
    await mounted();
    ui.stdin.write('主问题'); ui.stdin.write(KEYS.enter);
    await waitFor(() => terminalSnapshot(ui.writes()).lines.some(line => line.includes('主回答')));
    ui.stdin.write('/btw 旁支问题'); ui.stdin.write(KEYS.enter);
    await waitFor(() => terminalSnapshot(ui.writes()).lines.some(line => line.includes('旁支回答')));
    // 面板整屏覆盖：屏幕上看不到主对话内容，但能看到等待提示。
    let screen = terminalSnapshot(ui.writes());
    expect(screen.lines.some(line => line.includes('主回答'))).toBe(false);
    expect(screen.lines.some(line => line.includes('后台更新等待中'))).toBe(true);
    ui.stdin.write(KEYS.escape);
    await waitFor(() => terminalSnapshot(ui.writes()).lines.some(line => line.includes('主回答')));
    screen = terminalSnapshot(ui.writes());
    // 关闭面板后旁支内容从屏幕消失，且从未进入缓冲区（writes 全量不含）。
    expect(screen.lines.some(line => line.includes('旁支回答'))).toBe(false);
    expect(ui.writes()).not.toContain('旁支回答');
  } finally { ui.unmount(); }
});
```

（`renderInteractive` 的 FakeStdout 无 mouseTracking，无需处理。）

注意：`ui.writes()` 是 helpers 里 stdout.frames.join('')。若该测试在面板覆盖断言处因快照残留像素不稳定而失败，允许把 `expect(screen.lines.some(...)).toBe(false)` 调整为检查快照中主对话内容不在面板区域行（`.slice(2)` 之后不含 `主回答`），以实际快照行为校准，但"关闭后 `ui.writes()` 不含旁支回答"这条缓冲区级断言不可放宽。

```tsx
it('旁支面板打开期间主对话提交排队，关闭面板后按序补齐', async () => {
  const release = deferred<void>();
  const chatReply = vi.fn(async () => { await release.promise; return '主回答'; });
  const btwReply = vi.fn(async () => '旁支回答');
  const ui = render(<SessionApp options={options({ chatReply, btwReply })} />);
  await mounted();
  ui.stdin.write('主问题'); ui.stdin.write(KEYS.enter);
  await waitFor(() => frame(ui).includes('执行中'));
  ui.stdin.write('/btw 旁支问题'); ui.stdin.write(KEYS.enter);
  await waitFor(() => frame(ui).includes('旁支回答'));
  release.resolve();
  // 主任务在面板打开期间完成：提交排队，面板与缓冲区都看不到。
  await waitFor(() => !frame(ui).includes('执行中'));
  expect(frame(ui)).not.toContain('主回答');
  ui.stdin.write(KEYS.escape);
  await waitFor(() => frame(ui).includes('主回答'));
});
```

- [ ] **Step 3: 运行测试确认 RED**

Run: `pnpm vitest run packages/tui/test/session.test.tsx packages/tui/test/session-btw.test.tsx`
Expected: 新增/适配的测试失败（面板、入流、排队行为尚不存在）；保留的旧测试多数仍绿。

- [ ] **Step 4: 实现渲染核心**

4a. `packages/tui/src/header.tsx`：`SessionHeader` 的 props 改为 `{ info, width, launchedAt }`（删除 `busy`、`usage`）；删除 `usageLines` 与 `运行状态` 一行（静态流里动态状态会永久冻结，故整体移除；运行状态由活跃区 spinner 承担）。`copyHint` 保留。文件顶部如无其他使用同步清理。

4b. `packages/cli/src/session.ts`：删除第 699-700 行 `mouseTracking` 实现及其上方注释。

4c. `packages/tui/src/session.tsx` 按下述改造（行号为改造前参考）：

**导入**（第 3-4 行）：`ink` 导入加 `Static, useStdout`；保留 `useBoxMetrics`（面板用）。

**常量删除**：`MOUSE`（108）、`WHEEL_STEP`（109）、`thumbChar`（111）、`TOOL_SUMMARY`（87）。

**新类型与状态**（放在 `ToolEntry` 接口附近）：

```tsx
/** 静态流条目：ink <Static> 一次性渲染后流入终端缓冲区，不可回改。 */
type StreamItem =
  | { kind: 'header' }
  | { kind: 'message'; role: 'user' | 'assistant'; content: string; reportLines?: Array<{ text: string; truncate: boolean }> }
  | { kind: 'tool'; name: string; category: ToolCallCategory; summary: string; ok: boolean };
/** 整屏面板：旁支问答流（带输入行）或转录视图（只读）。 */
type Panel = { kind: 'btw' } | { kind: 'transcript' };
```

**状态替换**：
- `messages` → `const [stream, setStream] = useState<StreamItem[]>([{ kind: 'header' }]);` 与 `const [streamEpoch, setStreamEpoch] = useState(0);`
- `toolExpanded`（146）删除；新增 `const [runningTools, setRunningTools] = useState<Array<{ name: string; category: ToolCallCategory; summary: string }>>([]);` 与 `const runningToolsRef = useRef<Array<{ name: string; category: ToolCallCategory; summary: string }>>([]);`
- `btwView`/`btwViewRef`/`updateBtwView`（157-159）→ `const [panel, setPanelState] = useState<Panel>();` 与 `const panelRef = useRef<Panel | undefined>(undefined);` 与 `const updatePanel = (value: Panel | undefined) => { panelRef.current = value; setPanelState(value); };`
- 新增 `const [panelScrollUp, setPanelScrollUp] = useState(0);`、`const queueRef = useRef<StreamItem[]>([]);`
- `content` ref + 主视口 `useBoxMetrics`（116-117）→ 两个面板内容引用：

```tsx
const btwContent = useRef<DOMElement>(null);
const { height: btwContentHeight } = useBoxMetrics(btwContent);
const transcriptContent = useRef<DOMElement>(null);
const { height: transcriptContentHeight } = useBoxMetrics(transcriptContent);
```

**删除滚动机制**（223-254 整段）：`scrollUp`/`maxScroll`/`offset`/`scrollBy`/`thumb`/`thumbStart`/`drag`/`scrollToThumb`/`handleScrollbar` 全部删除；`viewport`/`height` 计算（217-224）删除。全文件 `setScrollUp(...)` 调用（342、395、518、672、710）按后文替换。

**新增提交与面板机制**（放在 `append` 原位置，替换 `append`）：

```tsx
// 提交静态流条目；面板打开期间排队，关闭面板时一次性刷入缓冲区。
const commit = (item: StreamItem) => {
  if (panelRef.current) { queueRef.current.push(item); return; }
  setStream((items) => [...items, item]);
};
const append = (role: 'user' | 'assistant', content: string) => commit({ kind: 'message', role, content });
const flushQueue = () => {
  const pending = queueRef.current.splice(0);
  if (pending.length) setStream((items) => [...items, ...pending]);
};
const closePanel = () => { updatePanel(undefined); setPanelScrollUp(0); flushQueue(); };
// 清屏由 Task 3 实现；本任务先提供仅重置静态流的版本。
const resetStream = (items: StreamItem[]) => {
  queueRef.current = [];
  setStream(items);
  setStreamEpoch((epoch) => epoch + 1);
};
```

**mouseTracking effect**（271-275）删除。

**工具调用进度**（407-421）替换为：

```tsx
// 工具调用条目：start 追加执行中条目显示在活跃区，end 原位移除并按完成顺序提交单行入流；
// 操作结束后迟到的事件直接丢弃。
progress.toolCall = (event) => {
  if (operation.current !== activeController) return;
  if (event.phase === 'start') {
    runningToolsRef.current = [...runningToolsRef.current, { name: event.name, category: event.category, summary: event.summary }];
    setRunningTools(runningToolsRef.current);
    return;
  }
  const items = runningToolsRef.current;
  const index = items.findLastIndex((item) => item.name === event.name);
  if (index < 0) return;
  const finished = items[index]!;
  runningToolsRef.current = items.filter((_, i) => i !== index);
  setRunningTools(runningToolsRef.current);
  commit({ kind: 'tool', name: finished.name, category: finished.category, summary: finished.summary, ok: event.ok });
};
```

**submit 内接线**：
- `submit` 开头（396 附近 `setActivity([])` 处）加 `runningToolsRef.current = []; setRunningTools([]);`
- 旁支视图判断：332 `const tell = btwViewRef.current ? appendBtw : append;` → `const tell = panelRef.current?.kind === 'btw' ? appendBtw : append;`；341-342 `updateBtwView(true); setScrollUp(0);` → `updatePanel({ kind: 'btw' }); setPanelScrollUp(0);`
- clear/resume 分支（512-531）：`updateBtwView(false); setBtwMessages([]); setScrollUp(0);` →

```tsx
updatePanel(undefined);
setBtwMessages([]);
// /clear 与 /resume 重置静态流（Task 3 在此基础上加真清屏转义）。
resetStream([{ kind: 'header' }, ...(result.kind === 'resume'
  ? result.messages.map((m): StreamItem => ({ kind: 'message', role: m.role, content: m.content }))
  : [{ kind: 'message' as const, role: 'assistant' as const, content: '已清空对话历史' }])]);
```

（其后 `if (result.kind === 'resume')` 分支里的 `setMessages(result.messages)` 删除——已在上面重置；`options.resetSession()` 保留。）

- review 分支（570 `setReview({...})` 前）加 `if (panelRef.current) closePanel();`，582-583 `setBusy(false); setActivity([]);` 处加 `runningToolsRef.current = []; setRunningTools([]);`
- registerAsk / registerFailure 两个 effect（187-200）的 handler 开头加 `if (panelRef.current) closePanel();`
- `finalize`（468-469 `setBusy(false); setActivity([]);`）加 `runningToolsRef.current = []; setRunningTools([]);`

**渲染部分重写**（776-819）：

```tsx
const renderStreamItem = (item: StreamItem, index: number) => item.kind === 'header'
  ? <Box key={index} flexDirection="column"><SessionHeader info={options.info} width={Math.max(1, fullWidth - 2)} launchedAt={launchedAt} /></Box>
  : item.kind === 'tool'
  ? <Text key={index} color="gray" dimColor wrap="truncate-end">{`${item.ok ? '✓' : '✗'} ${TOOL_ICONS[item.category]} ${safeText(item.name)}${item.summary ? ` ${safeText(item.summary)}` : ''}`}</Text>
  : item.role === 'user'
  ? <Box key={index} backgroundColor="gray"><Text color="black">{safeText(item.content)}</Text></Box>
  : item.reportLines
  ? <Box key={index} flexDirection="column">
    {item.reportLines.map(({ text, truncate }, lineIndex) => <Text key={lineIndex} wrap={truncate ? 'truncate-end' : 'wrap'}>{safeText(text).replace(/\n/g, '\\n')}</Text>)}
  </Box>
  : <Text key={index}>{safeText(item.content)}</Text>;
```

活跃区几何（替换原 viewport 计算）：

```tsx
// 活跃区状态行数：运行中工具、执行提示与 spinner、旁支进行提示、空闲时的会话用量。
const usageLines = !busy && !btwRunning && !panel && sessionUsage ? sessionUsage.split('\n') : [];
const statusHeight = runningTools.length + (busy ? activity.length + 1 : 0) + (!busy && btwRunning ? 1 : 0) + usageLines.length;
const frameHeight = statusHeight + inputHeight + hintHeight;
```

输入框渲染提取为局部函数供活跃区与面板共用：

```tsx
const renderInput = () => <Box width={width} borderStyle="single" borderColor="white" borderLeft={false} borderRight={false} borderTop={inputHeight >= 3} borderBottom={inputHeight >= 2} flexShrink={0}><Text wrap="truncate-start">{'> '}{commandInput ? <Text color="yellow">{safeText(input)}</Text> : safeText(input)}</Text></Box>;
```

**接管分支与 Static 共存**（767-775）：ask/failure/review 三个 early return 必须包含 `<Static>`（否则退出接管时 Static 重挂，会把整个静态流重复打印一遍）：

```tsx
if (ask) return <Box flexDirection="column" width={fullWidth}>
  <Static key={streamEpoch} items={stream}>{renderStreamItem}</Static>
  <EnvAskForm
    candidates={ask.request.candidates}
    onSubmit={(environments) => ask.resolve(environments)}
    onCancel={() => ask.resolve(undefined)}
    onAbort={() => { operation.current?.abort(); ask.resolve(undefined); }} />
</Box>;
if (failure) return <Box flexDirection="column" width={fullWidth}>
  <Static key={streamEpoch} items={stream}>{renderStreamItem}</Static>
  <StepFailedForm
    title={failure.info.title} reason={failure.info.reason} detail={failure.info.detail} allowSkip={failure.info.allowSkip}
    onDecision={(decision) => failure.resolve(decision)} />
</Box>;
if (review) return <Box flexDirection="column" width={fullWidth}>
  <Static key={streamEpoch} items={stream}>{renderStreamItem}</Static>
  <App env={review.env} initial={initialRoute(review.args.view, review.args.modules?.[0], review.args.runId, review.args.only)} onExitToParent={review.close} />
</Box>;
```

主返回（替换 782-819 整段）：

```tsx
return <Box flexDirection="column" width={fullWidth}>
  <Static key={streamEpoch} items={stream}>{renderStreamItem}</Static>
  {panel ? renderPanel() : <Box flexDirection="column" width={width} flexShrink={0}>
    {runningTools.map((tool, i) => <Text key={`tool-${i}`} color="gray" wrap="truncate-end">{`⏺ ${TOOL_ICONS[tool.category]} ${safeText(tool.name)}${tool.summary ? ` ${safeText(tool.summary)}` : ''}`}</Text>)}
    {busy && activity.map((line, i) => <Text key={`activity-${i}`} color="gray" wrap="truncate-end">  {safeText(line)}</Text>)}
    {busy && <Text color="gray" wrap="truncate-end">  {SPINNER[tick % SPINNER.length]} 执行中 {Math.max(0, Math.floor((Date.now() - startedAt) / 1000))}s，Ctrl+C 中断并等待清理</Text>}
    {!busy && btwRunning && <Text color="gray" wrap="truncate-end">  {SPINNER[tick % SPINNER.length]} 旁支提问进行中</Text>}
    {usageLines.map((line, i) => <Text key={`usage-${i}`} color="gray" wrap="truncate-end">{safeText(line)}</Text>)}
    {renderInput()}
    {hintHeight > 0 && picker && <Box width={width} flexDirection="column" flexShrink={0}>
      <Text bold wrap="truncate-end">{picker.title}</Text>
      {pickerWindow.map(({ item, index }) => <Text key={item.id} bold={index === picker.index}
        color={index === picker.index ? 'white' : 'gray'} wrap="truncate-end">{`${index === picker.index ? '› ' : '  '}${item.label}${item.badge ? `（${item.badge}）` : ''}`}</Text>)}
    </Box>}
    {hintHeight > 0 && !picker && <Box width={width} flexDirection="column" flexShrink={0}>
      {hintItems.map((item, i) => <Text key={item.name} bold={i === hintIndex} wrap="truncate-end"><Text color="yellow">/{item.name}</Text><Text color="gray"> {item.description}</Text></Text>)}
    </Box>}
  </Box>}
</Box>;
```

`renderPanel`（定义在主 return 之前；Task 2 会扩充转录分支，本任务先实现 btw 分支并预留 transcript 空分支）：

```tsx
// 整屏面板：标题、等待提示、内容窗口（绝对定位滚动）、btw 面板的输入行与页脚。
const btwStreamHeight = Math.max(1, rows - 3 - inputHeight - hintHeight);
const transcriptStreamHeight = Math.max(1, rows - 3);
const panelStreamHeight = panel?.kind === 'btw' ? btwStreamHeight : transcriptStreamHeight;
const panelContentHeight = panel?.kind === 'btw' ? btwContentHeight : panel?.kind === 'transcript' ? transcriptContentHeight : 0;
const panelMaxScroll = Math.max(0, panelContentHeight - panelStreamHeight);
const panelOffset = Math.min(panelScrollUp, panelMaxScroll);
const panelScrollBy = (delta: number) => setPanelScrollUp((value) => Math.max(0, Math.min(panelMaxScroll, Math.min(value, panelMaxScroll) + delta)));
const renderPanel = () => {
  const isBtw = panel!.kind === 'btw';
  return <Box flexDirection="column" width={fullWidth} flexShrink={0}>
    <Text bold wrap="truncate-end">{isBtw ? '  /btw 旁支提问' : '  转录视图'}</Text>
    <Text color="gray" wrap="truncate-end">  后台更新等待中，关闭面板后继续</Text>
    <Box height={panelStreamHeight} overflow="hidden" flexShrink={0}>
      <Box ref={isBtw ? btwContent : transcriptContent} position="absolute"
        top={-Math.max(0, panelContentHeight - panelStreamHeight - panelOffset)}
        width={Math.max(1, fullWidth - 2)} flexDirection="column">
        {isBtw ? <>
          {btwMessages.map((m, i) => m.role === 'user'
            ? <Box key={i} backgroundColor="gray"><Text color="black">{safeText(m.content)}</Text></Box>
            : <Text key={i}>{safeText(m.content)}</Text>)}
          {btwRunning && <Text color="gray" wrap="truncate-end">  {SPINNER[tick % SPINNER.length]} 旁支提问进行中</Text>}
          {busy && <Text color="gray" wrap="truncate-end">  {SPINNER[tick % SPINNER.length]} 主任务执行中 {Math.max(0, Math.floor((Date.now() - startedAt) / 1000))}s</Text>}
        </> : null}
      </Box>
    </Box>
    {isBtw && renderInput()}
    {isBtw && hintHeight > 0 && !picker && <Box width={width} flexDirection="column" flexShrink={0}>
      {hintItems.map((item, i) => <Text key={item.name} bold={i === hintIndex} wrap="truncate-end"><Text color="yellow">/{item.name}</Text><Text color="gray"> {item.description}</Text></Text>)}
    </Box>}
    <Text color="gray" wrap="truncate-end">{isBtw ? '↑/↓ 或 PageUp/PageDown 翻看 · Esc 关闭' : '↑/↓ 或 PageUp/PageDown 翻看 · Ctrl+O 或 Esc 关闭'}</Text>
  </Box>;
};
```

**useInput 重写**（619-766）：删除鼠标分支（622-629）与 pageUp 分支（676-680）；Ctrl+C 分支（630-638）在开头加 `if (panelRef.current) closePanel();`；在 Ctrl+O 分支（640-643）处改为：

```tsx
// Ctrl+O 打开/关闭转录面板（Task 2 实现 transcript 内容）；面板打开期间不响应。
if (key.ctrl && value === 'o' && !panelRef.current) {
  updatePanel({ kind: 'transcript' });
  setPanelScrollUp(0);
  return;
}
```

（Task 1 内转录面板打开后内容区为 null，仅验证开关行为——Task 2 填充内容。）

在 `idle` 计算后、picker 分支前插入面板按键处理：

```tsx
// 面板按键：Esc 关闭，PageUp/PageDown 与 ↑/↓ 翻看内容；转录面板只读，忽略其余输入。
if (panelRef.current) {
  const activePanel = panelRef.current;
  if (key.escape) { closePanel(); return; }
  if (key.pageUp || key.pageDown) { panelScrollBy(key.pageUp ? panelStreamHeight : -panelStreamHeight); return; }
  const candidatesActive = activePanel.kind === 'btw' && matchCommands(inputRef.current).length > 0;
  if ((key.upArrow || key.downArrow) && !candidatesActive) { panelScrollBy(key.upArrow ? 1 : -1); return; }
  if (activePanel.kind === 'transcript') return;
}
```

旁支相关判断替换：670-674 的 Esc 旁支分支删除（面板分支已覆盖）；691 `if (btwViewRef.current)` → `if (panelRef.current?.kind === 'btw')`；693/702/712 等处的 `btwViewRef.current` 同步替换；707-713 的 `updateBtwView(false); setScrollUp(0);` → `closePanel();`；699/702/716-728 的其余逻辑保持。

**光标定位**（603-618）替换为：

```tsx
const cursor = useCursor();
if ((busy && !input) || review || ask || reviewActive.current) cursor.setCursorPosition(undefined);
else {
  const chars = [...safeText(input)];
  const textWidth = chars.slice(0, Math.min(caret, chars.length)).reduce((sum, ch) => sum + ((ch.codePointAt(0) ?? 0) > 0xFF ? 2 : 1), 0);
  const x = Math.min(2 + textWidth, Math.max(0, width - 1));
  if (panelRef.current?.kind === 'btw') {
    // 面板帧：标题与提示 2 行 + 内容窗口 + 输入区 + 页脚，帧高恰为 rows 时光标补偿一行。
    const total = 2 + panelStreamHeight + inputHeight + hintHeight + 1;
    cursor.setCursorPosition({ x, y: 2 + panelStreamHeight + (inputHeight >= 3 ? 1 : 0) + (total >= rows ? 1 : 0) });
  } else if (panelRef.current?.kind === 'transcript') {
    cursor.setCursorPosition(undefined);
  } else {
    // Ink 仅在末行有内容、输出不以换行结尾时需要补偿一行。
    cursor.setCursorPosition({ x, y: statusHeight + (inputHeight >= 3 ? 1 : 0) + (frameHeight >= rows ? 1 : 0) });
  }
}
```

其余（历史导航、编辑、补全、picker、submit 主体、runSession）不变。

- [ ] **Step 5: 运行测试确认 GREEN**

Run: `pnpm vitest run packages/tui/test/session.test.tsx packages/tui/test/session-btw.test.tsx packages/tui/test/session-restart.test.tsx`
Expected: PASS。光标类测试（648/664/677）按新布局公式验证：`frameHeight = statusHeight + inputHeight + hintHeight`，帧贴屏幕底部时输入文本行的绝对行 = `rows - (inputHeight - 1 - (inputHeight >= 3 ? 1 : 0)) - 下方提示行数`；如实际快照与预想差一，按快照实测校准断言数值并在计划外记录原因。

- [ ] **Step 6: 全包测试与类型检查**

Run: `pnpm vitest run packages/tui` && `pnpm typecheck`
Expected: PASS（views-*.test.tsx 审核界面不受影响）。

- [ ] **Step 7: README 同步**

- 第 37 行：把「↑/↓ 在已提交的历史输入间切换（输入 `/` 显示候选时用于切换候选），PageUp/PageDown 与鼠标滚轮翻看历史。工具调用条目默认折叠：只显示当前执行中的工具（带分类图标），已结束的条目收起为一行数量提示；Ctrl+O 展开或收起全部工具调用记录，展开状态在下一次操作间保持。」改为「↑/↓ 在已提交的历史输入间切换（输入 `/` 显示候选时用于切换候选）。已完成的消息与工具调用（灰色单行，带状态与分类图标）按完成顺序流入终端缓冲区，用终端原生滚动条或滚轮翻看历史；屏幕底部只保留执行状态与输入区，输入区紧随内容而非钉在底部。会话空闲时输入区上方显示当前会话的累计用量。」
- 第 49 行：整段按下面替换（保持既有精确、限界式风格）：

「**旁支提问：** `/btw <问题>` 打开旁支面板：整屏显示本次会话的旁支问答（PageUp/PageDown 或 ↑/↓ 翻看），主对话内容不在面板中显示，按 Esc 关闭面板返回主对话。面板打开期间主对话输出暂停显示（面板顶部有一行提示），关闭面板时一次性补齐；旁支问答不流入终端缓冲区，翻看主对话历史不会看到旁支内容。旁支问答基于当前对话已有内容和提问时读取的四项统计快照向聊天模型追问一次；问题与回答不进入主模型上下文、不写入会话存档、不生成标题，`/resume` 后不会出现，进程退出即消失，只读会话也可使用。面板内直接输入普通文本即继续追问（等价 `/btw <问题>`）；输入其他斜杠命令先关闭面板回到主对话再执行。旁支请求与普通聊天共用同一组只读查询工具、只读助手系统指令、脱敏和备用模型，单次提问最多 60 步，同样不能写入、确认或执行命令；与普通聊天不同，命中当前配置密钥的历史或输入按脱敏后继续，不整轮拒绝。后续 `/btw` 会附带最近 20 条旁支问答（仅内存，超出淘汰最旧），便于引用上一次回答；保存的是脱敏后的问题文本。`/btw` 不带问题时只显示用法；同一时间只允许一个旁支请求。命令或聊天执行中也可提交 `/btw`：旁支请求与主任务并发运行，主任务不中断，面板中显示主任务仍在执行的提示；执行中在主对话输入其他内容仍被丢弃。旁支请求进行中按 Esc 只关闭面板，请求继续在后台完成，再次 `/btw` 可回看；运行中 Ctrl+C 取消旁支请求并关闭面板，主操作不受影响；再次 Ctrl+C 才请求取消主操作。`/clear`、`/resume` 与退出会先中止并等待在途旁支请求收尾，并关闭旁支面板。」

- 第 88 行：「会话页头显示当前会话的累计用量」改为「会话空闲时输入区上方显示当前会话的累计用量」。

- [ ] **Step 8: 提交**

```bash
git add -A
git commit -m "feat(tui): 会话主界面改为流式渲染，/btw 改为整屏面板"
```

---

### Task 2: Ctrl+O 转录面板

**Files:**
- Modify: `packages/tui/src/session.tsx`（renderPanel 的 transcript 分支）
- Test: `packages/tui/test/session.test.tsx`

**Interfaces:**
- Consumes: Task 1 的 `Panel`/`renderPanel`/`panelScrollBy`/`closePanel`/`renderStreamItem`/`runningTools`。
- Produces: 无新接口（Ctrl+O 开关行为已在 Task 1 预留）。

- [ ] **Step 1: 写失败测试（RED）**

在 `session.test.tsx` 工具条目测试区域新增：

```tsx
it('Ctrl+O 打开转录面板，Esc 关闭；打开期间主提交排队', async () => {
  const gate = deferred<void>();
  const ui = render(<SessionApp options={toolOptions(async (_tokens, _signal, onProgress) => {
    onProgress?.toolCall?.({ phase: 'start', name: 'db_query', category: 'db', summary: 'query=users', ok: false });
    await gate.promise;
    onProgress?.toolCall?.({ phase: 'end', name: 'db_query', category: 'db', summary: 'query=users', ok: true });
    return { kind: 'log', code: 0, lines: ['完成'] };
  })} />);
  ui.stdin.write('/status'); ui.stdin.write(KEYS.enter);
  await waitFor(() => frame(ui).includes('⏺ ▤ db_query query=users'));
  ui.stdin.write('\u000f');
  await waitFor(() => frame(ui).includes('转录视图'));
  // 转录面板重渲静态流（含头部）并显示运行中工具。
  expect(frame(ui)).toContain('AI Agent Command Line Client');
  expect(frame(ui)).toContain('⏺ ▤ db_query query=users');
  gate.resolve();
  await new Promise((resolve) => setTimeout(resolve, 100));
  // 面板打开期间命令完成：提交排队，面板中看不到。
  expect(frame(ui)).not.toContain('退出码 0');
  ui.stdin.write(KEYS.escape);
  await waitFor(() => frame(ui).includes('退出码 0') && frame(ui).includes('✓ ▤ db_query'));
  expect(frame(ui)).not.toContain('转录视图');
  // 再次 Ctrl+O 可重新打开，Ctrl+O 也可关闭。
  ui.stdin.write('\u000f');
  await waitFor(() => frame(ui).includes('转录视图'));
  ui.stdin.write('\u000f');
  await waitFor(() => !frame(ui).includes('转录视图'));
});
```

- [ ] **Step 2: 运行确认 RED**

Run: `pnpm vitest run packages/tui/test/session.test.tsx -t "转录面板"`
Expected: FAIL（transcript 分支内容区为 null）。

- [ ] **Step 3: 实现 transcript 分支**

`renderPanel` 的内容区 `</>` 后（`isBtw ? … : null` 的 null 处）替换为 transcript 内容：

```tsx
        : <>
          {stream.map(renderStreamItem)}
          {runningTools.map((tool, i) => <Text key={`running-${i}`} color="gray" wrap="truncate-end">{`⏺ ${TOOL_ICONS[tool.category]} ${safeText(tool.name)}${tool.summary ? ` ${safeText(tool.summary)}` : ''}`}</Text>)}
        </>
```

- [ ] **Step 4: 运行确认 GREEN**

Run: `pnpm vitest run packages/tui/test/session.test.tsx`
Expected: PASS。

- [ ] **Step 5: README 同步**

第 37 行在「会话空闲时输入区上方显示当前会话的累计用量。」后追加：「Ctrl+O 打开转录面板：整屏重渲已提交对话并显示运行中工具，PageUp/PageDown 或 ↑/↓ 翻看，Ctrl+O 或 Esc 关闭；面板打开期间主对话输出暂停显示，关闭时一次性补齐。」

- [ ] **Step 6: 提交**

```bash
git add -A
git commit -m "feat(tui): Ctrl+O 打开转录面板浏览已提交对话"
```

---

### Task 3: /clear 与 /resume 真清屏

**Files:**
- Modify: `packages/tui/src/session.tsx`（`resetStream` → `clearScreen`）
- Test: `packages/tui/test/session.test.tsx`、`packages/tui/test/session-restart.test.tsx`

**Interfaces:**
- Consumes: Task 1 的 `resetStream(items)` 与 streamEpoch。
- Produces: `clearScreen(items)` —— 写 `\u001b[2J\u001b[3J\u001b[H` 后重置静态流。

- [ ] **Step 1: 写失败测试（RED）**

`session.test.tsx` 中新增（放在 clear 测试附近）：

```tsx
it('/clear 清屏并重置静态流，旧内容不重放', async () => {
  const runSlashCommand = vi.fn(async (tokens: string[]) => tokens[0] === 'clear' ? { kind: 'clear' as const } : { kind: 'log' as const, code: 0, lines: [] });
  const ui = renderInteractive(<SessionApp options={{ ...longReply(5), runSlashCommand }} />);
  try {
    await mounted();
    ui.stdin.write('你好'); ui.stdin.write(KEYS.enter);
    await waitFor(() => ui.writes().includes('回复行4'));
    const before = ui.writes();
    ui.stdin.write('/clear'); ui.stdin.write(KEYS.enter);
    await waitFor(() => ui.writes().includes('已清空对话历史'));
    const after = ui.writes().slice(before.length);
    // 清屏序列 + 新静态流从空白屏幕开始，不重放旧内容。
    expect(after).toContain('\u001b[2J\u001b[3J');
    expect(after).not.toContain('回复行0');
    expect(after).toContain('已清空对话历史');
  } finally { ui.unmount(); }
});
```

`session-restart.test.tsx` 中 `/resume` 之后（第 70 行 `expect(second.frame()).toContain('第一轮回答');` 前后）追加：

```tsx
  // /resume 同样真清屏：清屏序列已写入 stdout。
  expect(second.ui.frames.join('')).toContain('\u001b[2J\u001b[3J');
```

- [ ] **Step 2: 运行确认 RED**

Run: `pnpm vitest run packages/tui/test/session.test.tsx -t "清屏" && pnpm vitest run packages/tui/test/session-restart.test.tsx`
Expected: FAIL（尚未写清屏序列）。

- [ ] **Step 3: 实现 clearScreen**

`session.tsx` 顶部 ink 导入加 `useStdout`；组件内（`resetStream` 定义处）替换为：

```tsx
const { write } = useStdout();
// /clear 与 /resume 真清屏：擦除可视区与回滚缓冲区后从空白屏幕重开静态流；
// 换 key 重挂 <Static> 重置其内部已渲染索引，让新列表全部重新打印。
const clearScreen = (items: StreamItem[]) => {
  write('\u001b[2J\u001b[3J\u001b[H');
  queueRef.current = [];
  setStream(items);
  setStreamEpoch((epoch) => epoch + 1);
};
```

submit 的 clear/resume 分支中 `resetStream(...)` 改名调用 `clearScreen(...)`（参数不变）。

- [ ] **Step 4: 运行确认 GREEN**

Run: `pnpm vitest run packages/tui/test/session.test.tsx packages/tui/test/session-btw.test.tsx packages/tui/test/session-restart.test.tsx`
Expected: PASS。

- [ ] **Step 5: README 同步**

第 37 行「`/clear` 清空对话历史并开始新会话」相关描述处（或命令清单后的行为段落）追加一句：「`/clear` 与 `/resume` 会清屏并清空回滚缓冲区（发送 ED 2 与 ED 3 序列），从空白屏幕开始显示新内容；不支持清回滚缓冲区的终端忽略 ED 3，只清可视区。」放在第 37 行段落末尾。

- [ ] **Step 6: 提交**

```bash
git add -A
git commit -m "feat(tui): /clear 与 /resume 真清屏"
```

---

### Task 4: 全量验证与真机清单

**Files:**
- 无代码改动（验证任务）；发现问题则修复后重跑本任务。

- [ ] **Step 1: 全量测试**

Run: `pnpm vitest run 2>&1 | Tee-Object -FilePath vitest-full.log; echo EXIT:$LASTEXITCODE`（PowerShell；确保拿到真实退出码，不要用管道 tail 掩盖）
Expected: 全部通过，EXIT:0。

- [ ] **Step 2: 类型检查与构建**

Run: `pnpm typecheck` 与 `pnpm build`
Expected: 均退出码 0。

- [ ] **Step 3: 真机验证清单（Windows Terminal，需用户配合）**

构建后运行 `pnpm crosscheck` 逐项确认，把结果回报给用户：
1. 屏幕右侧只剩 Windows Terminal 原生滚动条（无自绘滚动条）；
2. 滚轮与拖拽原生滚动条可翻看全部历史；
3. `/btw <问题>` 打开整屏面板，翻看、追问、Esc 关闭、主提交在关闭后补齐；
4. Ctrl+O 转录面板开关正常；
5. `/clear` 与 `/resume` 清屏后从空白屏幕开始，无错位残留；
6. 进入/退出审核界面无残留错位；
7. 光标始终定位在输入文本行。

- [ ] **Step 4: 收尾提交（如有修复）**

```bash
git add -A
git commit -m "fix(tui): 流式渲染真机验证问题修复"
```

（无修复则跳过。）
