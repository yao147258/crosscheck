# impact 延期项 A1–A6（含 B2）修复实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 修复 `docs/superpowers/2026-11-22-requirement-docs-deferred-items.md` 中 impact 侧的六个延期项（A1–A6）及 A2 顺带指出的 B2，使宿主故障、目录截断、大小写不一致、目录写错和文件超限都能被正确诊断或校正。

**Architecture:** 在 `@crosscheck/discovery` 引入 `ProjectHostError` 宿主错误类（A2），由 `impact` 与 `reqs` 的展开 catch 上抛；`impact` 快照侧接入磁盘列目录诊断回调（A1）、展开前做磁盘大小写校正（A5）、两侧空目录诊断（A3）与每侧 100 文件共享上限（A6）；`analyzeImpact` 补充笔记来源的范围变化提醒（A4）。新诊断码统一登记进 `report.ts` 的 messages 表。

**Tech Stack:** TypeScript、Vitest 5、pnpm workspace（`@crosscheck/discovery`、`@crosscheck/core`、`crosscheck` CLI）。

**设计文档：** `docs/superpowers/specs/2026-11-28-impact-deferred-fixes-design.md`

## Global Constraints

- Node.js >=22.12，pnpm 9；不要新增第三方依赖。
- 构建固定 esbuild 0.28.2；不改动构建配置。
- 注释与提交信息使用中文，风格参照周围代码；提交信息结尾加 `Co-Authored-By: Claude Code <noreply@anthropic.com>`。
- 所有测试命令在仓库根 `E:\crosscheck` 运行；单文件测试用 `pnpm vitest run <文件>`。
- 不得修改 `expandRequirementDocs` / `createDiskDocLister` 的现有函数签名（A2 只新增错误类，A6 的上限计数在 `snapshot.ts` 侧实现）。
- 公开报告的诊断码必须登记在 `packages/cli/src/impact/report.ts` 的 `messages` 表中，不得依赖未知码降级为 `analysis-gap`。

---

### Task 1: A2 + B2 — 宿主类 I/O 故障上抛为 `ProjectHostError`

**Files:**
- Modify: `packages/discovery/src/files.ts`（新增错误类，改 `list` 的 catch 与 `realpath` 失败分支）
- Modify: `packages/discovery/src/index.ts:4`（导出）
- Modify: `packages/cli/src/impact/snapshot.ts:194-195`（展开 catch 上抛）
- Modify: `packages/cli/src/reqs.ts:32-37`（展开 catch 重抛）
- Test: `packages/discovery/test/files.test.ts`、`packages/cli/test/impact-host-error.test.ts`（新建）、`packages/cli/test/reqs-plan.test.ts`

**Interfaces:**
- Produces: `ProjectHostError`（`@crosscheck/discovery` 具名导出，`extends Error`）。`createProjectReader().list` 对带 errno `code` 且非 `ENOENT`/`ENOTDIR` 的故障抛 `ProjectHostError`；`ENOTDIR` 与无 `code` 的错误保持现有普通 `Error` 语义。`impact`（退出码 3，diagnostics `host-error`）与 `reqs`（退出码 3）按宿主错误处理。

- [ ] **Step 1: 写 discovery 失败测试**

在 `packages/discovery/test/files.test.ts` 顶部，把现有 mock 工厂扩展 `opendir`（保留原实现透传），并导入 `ProjectHostError`：

```ts
vi.mock('node:fs/promises', async (importOriginal) => {
  const original = await importOriginal<typeof import('node:fs/promises')>();
  return { ...original, lstat: vi.fn(original.lstat), opendir: vi.fn(original.opendir) };
});
import { createProjectReader, ProjectHostError } from '../src/index';
```

在“目录枚举” describe 内新增用例：

```ts
it('带 errno 码的宿主读取故障上抛 ProjectHostError，ENOTDIR 保持普通错误', async () => {
  await mkdir(join(root, 'sub'));
  const reader = createProjectReader(root);
  vi.mocked(fs.opendir).mockRejectedValueOnce(Object.assign(new Error('拒绝访问'), { code: 'EACCES' }));
  await expect(reader.list('sub')).rejects.toBeInstanceOf(ProjectHostError);
  vi.mocked(fs.opendir).mockRejectedValueOnce(Object.assign(new Error('不是目录'), { code: 'ENOTDIR' }));
  const error = await reader.list('sub').then(() => undefined, (e: unknown) => e);
  expect(error).toBeInstanceOf(Error);
  expect(error).not.toBeInstanceOf(ProjectHostError);
});
```

- [ ] **Step 2: 运行确认失败**

Run: `pnpm vitest run packages/discovery/test/files.test.ts`
Expected: 新用例 FAIL（`ProjectHostError` 未导出，编译报错或断言失败）。

- [ ] **Step 3: 实现**

`packages/discovery/src/files.ts`，在 `UnsafeProjectPathError` 之后新增：

```ts
/** 宿主读取故障（权限、I/O 等）；调用方应按宿主错误处理，而不是输入问题。 */
export class ProjectHostError extends Error {}
```

`list` 中 `realpath(projectRoot)` 失败分支（现第 40 行）改为：

```ts
catch { signal?.throwIfAborted(); throw new ProjectHostError('读取项目文件失败'); }
```

`list` 的外层 catch（现第 76-84 行）改为：

```ts
      } catch (error) {
        signal?.throwIfAborted();
        if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
          options?.onDiagnostic?.('目录已不存在，扫描不完整');
          return [];
        }
        if (error instanceof Error && !('code' in error)) throw error;
        // ENOTDIR 属于输入问题（声明的目录其实是文件）；其余带码错误按宿主故障上抛。
        if (typeof (error as NodeJS.ErrnoException).code === 'string' && (error as NodeJS.ErrnoException).code !== 'ENOTDIR') throw new ProjectHostError('读取项目文件失败');
        throw new Error('读取项目文件失败');
      }
```

`packages/discovery/src/index.ts` 第 4 行改为：

```ts
export { ProjectHostError, createProjectReader, isSafeProjectPath, normalizeSafeProjectPath } from './files';
```

`readText` 不改（其宿主错误已由调用方按普通异常上抛到顶层退出 3）。

- [ ] **Step 4: 运行 discovery 测试确认通过**

Run: `pnpm vitest run packages/discovery/test/files.test.ts`
Expected: PASS（含既有用例）。

- [ ] **Step 5: 写 impact 与 reqs 的失败测试**

新建 `packages/cli/test/impact-host-error.test.ts`：

```ts
import * as fs from 'node:fs/promises';
import { afterEach, expect, it, vi } from 'vitest';
import type { ImpactReport } from '@crosscheck/core';
import { cliMain } from '../src/main';
import { cleanupImpactRepos, impactPut as put, impactRepo as repo } from './impact-test-helper';

// spy 模式：默认透传原实现，仅对 opendir 注入宿主故障。
vi.mock('node:fs/promises', { spy: true });

afterEach(async () => {
  vi.restoreAllMocks();
  await cleanupImpactRepos();
});

it('需求文档目录宿主读取故障按宿主错误退出三', async () => {
  const { root, git } = await repo();
  await put(root, '.crosscheck/config.yaml', 'requirementsDocs: [docs/]');
  await put(root, 'docs/a.md', '甲');
  git('add', '.'); git('commit', '-m', '初始');
  const original = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
  vi.mocked(fs.opendir).mockImplementation(((path: Parameters<typeof fs.opendir>[0], options?: Parameters<typeof fs.opendir>[1]) =>
    String(path).replaceAll('\\', '/').endsWith('/docs')
      ? Promise.reject(Object.assign(new Error('宿主故障'), { code: 'EACCES' }))
      : (original.opendir as typeof fs.opendir)(path, options)) as typeof fs.opendir);
  const lines: string[] = [];
  const dependencies = Object.defineProperty({}, 'modelOptions', { get() { throw new Error('不能加载模型'); } });
  const code = await cliMain(['impact', '--project', root, '--json'], { log: (s) => lines.push(s), dependencies });
  expect(code).toBe(3);
  const report = JSON.parse(lines[0]!) as ImpactReport;
  expect(report.diagnostics).toEqual([{ code: 'host-error', message: '宿主读取失败，无法完成分析' }]);
});
```

在 `packages/cli/test/reqs-plan.test.ts` 末尾新增（复用文件内现有的 `project`、`deps`、`finish`、`c1`、`c2`、`fs`）：

```ts
it('需求文档目录宿主读取故障按宿主错误退出三，不调用模型', async () => {
  const { root } = await project();
  const original = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
  vi.mocked(fs.opendir).mockImplementation(((path: Parameters<typeof fs.opendir>[0], options?: Parameters<typeof fs.opendir>[1]) =>
    String(path).replaceAll('\\', '/').endsWith('/docs')
      ? Promise.reject(Object.assign(new Error('宿主故障'), { code: 'EACCES' }))
      : (original.opendir as typeof fs.opendir)(path, options)) as typeof fs.opendir);
  const model = scriptedModel([finish([c1, c2])]);
  const code = await cliMain(['reqs', '--module', 'M', '--project', root], { log: () => {}, dependencies: deps(model) });
  expect(code).toBe(3);
  expect(model.doGenerateCalls).toHaveLength(0);
});
```

- [ ] **Step 6: 运行确认失败**

Run: `pnpm vitest run packages/cli/test/impact-host-error.test.ts packages/cli/test/reqs-plan.test.ts`
Expected: 两个新用例 FAIL（impact 得到退出码 2，reqs 得到退出码 2）。

- [ ] **Step 7: 实现 impact 与 reqs 的上抛**

`packages/cli/src/impact/snapshot.ts` 第 6 行导入加入 `ProjectHostError`：

```ts
import { createDiskDocLister, createProjectReader, expandRequirementDocs, isSafeProjectPath, parseDocEntry, ProjectHostError, type DocDirLister } from '@crosscheck/discovery';
```

展开 catch（现第 195 行）改为：

```ts
        catch (e) { abort(); if (e instanceof ImpactHostError) throw e; if (e instanceof ProjectHostError) throw new ImpactHostError('需求文档目录读取失败'); diag(snap, 'restricted-input', '', '需求文档目录无法展开或超过上限'); continue; }
```

`packages/cli/src/reqs.ts` 第 6 行导入加入 `ProjectHostError`，展开 catch（现第 32-37 行）改为：

```ts
    } catch (error) {
      sig.throwIfAborted();
      // 宿主类读取故障不按输入问题降级，交由顶层按宿主错误退出 3。
      if (error instanceof ProjectHostError) throw error;
      const message = error instanceof Error ? error.message : '需求文档展开失败';
      log(redactor.text(resolved.from === 'auto-notes' ? autoNotesDocsGuidance(message) : message));
      return 2;
    }
```

- [ ] **Step 8: 运行测试确认通过**

Run: `pnpm vitest run packages/cli/test/impact-host-error.test.ts packages/cli/test/reqs-plan.test.ts packages/cli/test/impact.test.ts packages/cli/test/impact-docs-dir.test.ts`
Expected: 全部 PASS。

- [ ] **Step 9: 提交**

```bash
git add packages/discovery/src/files.ts packages/discovery/src/index.ts packages/discovery/test/files.test.ts packages/cli/src/impact/snapshot.ts packages/cli/src/reqs.ts packages/cli/test/impact-host-error.test.ts packages/cli/test/reqs-plan.test.ts
git commit -m "fix(impact,reqs): 宿主类目录读取故障按退出码 3 上抛

Co-Authored-By: Claude Code <noreply@anthropic.com>"
```

---

### Task 2: A1 — 磁盘列目录诊断接入

**Files:**
- Modify: `packages/cli/src/impact/snapshot.ts:187-196`（lister 传入 `onDiagnostic`）
- Modify: `packages/cli/src/impact/report.ts:36-47`（messages 表新增 `doc-dir-incomplete`）
- Test: `packages/cli/test/impact-docs-dir.test.ts`

**Interfaces:**
- Consumes: `createDiskDocLister(reader, onDiagnostic?)` 第二参数（现有签名）。
- Produces: 诊断码 `doc-dir-incomplete`（`file` 为正在展开的目录路径）。

- [ ] **Step 1: 改造测试助手并写失败测试**

`packages/cli/test/impact-docs-dir.test.ts` 的 `analyze` 助手改为同时返回退出码，并更新现有三处调用点（`documentChanges(await analyze(root))` → `documentChanges((await analyze(root)).report)`）：

```ts
async function analyze(root: string) {
  const lines: string[] = [];
  // 访问模型配置即抛错，确保 impact 完全不走模型路径。
  const dependencies = Object.defineProperty({}, 'modelOptions', { get() { throw new Error('不能加载模型'); } });
  const code = await cliMain(['impact', '--project', root, '--json'], { log: (s) => lines.push(s), dependencies });
  return { code, report: JSON.parse(lines[0]!) as ImpactReport };
}
```

在文件末尾新增用例（顶部需补导入 `symlink`）：

```ts
import { rm, symlink } from 'node:fs/promises';

it('文档目录里有符号链接时给出展开不完整诊断并退出二', async () => {
  const { root, git } = await repo();
  await put(root, '.crosscheck/config.yaml', 'requirementsDocs: [docs/]');
  await put(root, 'docs/a.md', '甲');
  await symlink(path.join(root, 'docs'), path.join(root, 'docs', 'link'), 'junction');
  git('add', '.'); git('commit', '-m', '初始');
  const { code, report } = await analyze(root);
  expect(code).toBe(2);
  expect(report.complete).toBe(false);
  expect(report.diagnostics.some((d) => d.code === 'doc-dir-incomplete' && d.side === 'current')).toBe(true);
});
```

- [ ] **Step 2: 运行确认失败**

Run: `pnpm vitest run packages/cli/test/impact-docs-dir.test.ts`
Expected: 新用例 FAIL（退出码为 0，无该诊断）。

- [ ] **Step 3: 实现**

`packages/cli/src/impact/snapshot.ts`，当前侧展开循环（现第 187-196 行）改为：

```ts
  for (const side of ['base', 'current'] as const) {
    const snap = side === 'base' ? base : current;
    // 当前侧读磁盘，基线侧读 Git 对象；两侧共用同一套展开规则。目录允许为空：某一侧可能还没有该目录。
    // 列目录的截断、符号链接跳过等不完整信号要落到当前侧诊断，避免把截断当无影响。
    let expandingDir = '';
    const lister: DocDirLister = side === 'current' ? createDiskDocLister(createProjectReader(git.root), (message) => diag(snap, 'doc-dir-incomplete', expandingDir, message)) : (dir) => git.listTreeFiles(dir);
    docs: for (const entry of docEntries(snap)) {
      let files: string[];
      if (parseDocEntry(entry).directory) {
        expandingDir = parseDocEntry(entry).path;
        try { files = await expandRequirementDocs([entry], lister, signal, { allowEmpty: true }); }
        catch (e) { abort(); if (e instanceof ImpactHostError) throw e; if (e instanceof ProjectHostError) throw new ImpactHostError('需求文档目录读取失败'); diag(snap, 'restricted-input', '', '需求文档目录无法展开或超过上限'); continue; }
      } else files = [entry];
```

（`expandingDir` 声明与 `lister` 行是新增；`docs:` 标签、try/catch 及 else 分支为现有代码，仅缩进随循环体保持不变。）

`packages/cli/src/impact/report.ts` 的 `messages` 表新增一行（放在 `'history-incomplete'` 之后）：

```ts
  'doc-dir-incomplete': '需求文档目录展开不完整，可能遗漏文件',
```

- [ ] **Step 4: 运行测试确认通过**

Run: `pnpm vitest run packages/cli/test/impact-docs-dir.test.ts packages/cli/test/impact.test.ts`
Expected: 全部 PASS。

- [ ] **Step 5: 写截断回归测试**

在 `packages/cli/test/impact-docs-dir.test.ts` 新增（`writeFile` 需从 `node:fs/promises` 导入）：

```ts
it('文档目录超过单目录条目上限被截断时给出诊断，不把截断当无影响', async () => {
  const { root, git } = await repo();
  await put(root, '.crosscheck/config.yaml', 'requirementsDocs: [docs/]');
  await put(root, 'docs/a.md', '甲');
  await Promise.all(Array.from({ length: 5001 }, (_, i) => put(root, `docs/filler-${i}.txt`, '占位')));
  git('add', '.'); git('commit', '-m', '初始');
  const { code, report } = await analyze(root);
  expect(code).toBe(2);
  expect(report.diagnostics.some((d) => d.code === 'doc-dir-incomplete' && d.side === 'current')).toBe(true);
});
```

说明：5002 个条目必然触发磁盘侧 5000 条截断；断言只针对诊断与退出码，不针对具体变更种类（截断按 `opendir` 顺序，不可断言哪个 `.md` 被漏列）。

- [ ] **Step 6: 运行确认通过**

Run: `pnpm vitest run packages/cli/test/impact-docs-dir.test.ts`
Expected: PASS（本实现先于测试已就位；若 FAIL 说明诊断未覆盖截断路径，回头检查 `createDiskDocLister` 回调接线）。

- [ ] **Step 7: 提交**

```bash
git add packages/cli/src/impact/snapshot.ts packages/cli/src/impact/report.ts packages/cli/test/impact-docs-dir.test.ts
git commit -m "fix(impact): 需求文档目录展开不完整时给出诊断

Co-Authored-By: Claude Code <noreply@anthropic.com>"
```

---

### Task 3: A5 — 展开前磁盘大小写校正

**Files:**
- Modify: `packages/cli/src/impact/snapshot.ts`（新增 `correctCase` 助手，接入展开循环）
- Test: `packages/cli/test/impact-docs-dir.test.ts`

**Interfaces:**
- Produces: `snapshot.ts` 内部助手 `correctCase(entryPath: string): Promise<string>`（模块闭包内，不导出）；展开循环使用的 `entry` 统一为校正后的路径，两侧共用。

- [ ] **Step 1: 写失败测试**

在 `packages/cli/test/impact-docs-dir.test.ts` 新增两个用例（依赖大小写不敏感文件系统，即 Windows 与 macOS 默认行为）：

```ts
it('配置目录大小写与磁盘不一致时校正大小写，不误报 added', async () => {
  const { root, git } = await repo();
  await put(root, '.crosscheck/config.yaml', 'requirementsDocs: [Docs/]');
  await put(root, 'docs/a.md', '甲');
  git('add', '.'); git('commit', '-m', '初始');
  const { code, report } = await analyze(root);
  expect(code).toBe(0);
  expect(report.complete).toBe(true);
  expect(documentChanges(report)).toEqual({});
});

it('配置显式文件大小写与磁盘不一致时同样校正', async () => {
  const { root, git } = await repo();
  await put(root, '.crosscheck/config.yaml', 'requirementsDocs: [Docs/a.md]');
  await put(root, 'docs/a.md', '甲');
  git('add', '.'); git('commit', '-m', '初始');
  const { code, report } = await analyze(root);
  expect(code).toBe(0);
  expect(report.complete).toBe(true);
  expect(documentChanges(report)).toEqual({});
});
```

- [ ] **Step 2: 运行确认失败**

Run: `pnpm vitest run packages/cli/test/impact-docs-dir.test.ts`
Expected: 两个新用例 FAIL（文档被误报 `added`，退出码 0 但 changes 非空）。

- [ ] **Step 3: 实现**

`packages/cli/src/impact/snapshot.ts` 顶部 `node:fs/promises` 导入加入 `readdir`：

```ts
import { lstat, open, opendir, readdir } from 'node:fs/promises';
```

在 `docEntries` 定义之后、两侧展开循环之前插入助手：

```ts
  // 大小写校正：磁盘不区分大小写而 Git 字面 pathspec 区分，配置写错大小写会把全部文档误报成 added。
  // 从仓库根逐段按磁盘实际条目名校正，两侧共用；找不到或列目录失败时保留原路径，交给下游诊断。
  const caseNames = new Map<string, string[] | null>();
  const correctCase = async (entryPath: string): Promise<string> => {
    let prefix = '', corrected = '';
    for (const part of entryPath.split('/')) {
      let names = caseNames.get(prefix);
      if (names === undefined) {
        try { names = (await readdir(prefix ? path.join(git.root, ...prefix.split('/')) : git.root)).sort(); }
        catch { names = null; }
        caseNames.set(prefix, names);
      }
      if (!names) return entryPath;
      const match = names.find((name) => name.toLowerCase() === part.toLowerCase());
      if (!match) return entryPath;
      corrected = corrected ? `${corrected}/${match}` : match;
      prefix = corrected;
    }
    return corrected;
  };
```

展开循环开头（Task 2 之后的形态）把 `entry` 的来源改为校正后的路径：

```ts
    docs: for (const rawEntry of docEntries(snap)) {
      const parsedEntry = parseDocEntry(rawEntry);
      const entry = validPath(rawEntry) && parsedEntry.path ? (parsedEntry.directory ? `${await correctCase(parsedEntry.path)}/` : await correctCase(parsedEntry.path)) : rawEntry;
      let files: string[];
```

循环体内原有的 `parseDocEntry(entry)`、`expandingDir`、A3 之后的目录登记等一律使用这个 `entry`（Task 4 会在此之上登记目录展开数）。

- [ ] **Step 4: 运行测试确认通过**

Run: `pnpm vitest run packages/cli/test/impact-docs-dir.test.ts packages/cli/test/impact.test.ts packages/cli/test/impact-host-error.test.ts`
Expected: 全部 PASS。

- [ ] **Step 5: 提交**

```bash
git add packages/cli/src/impact/snapshot.ts packages/cli/test/impact-docs-dir.test.ts
git commit -m "fix(impact): 需求文档路径按磁盘校正大小写，两侧共用

Co-Authored-By: Claude Code <noreply@anthropic.com>"
```

---

### Task 4: A3 — 两侧目录条目都展开为空时给诊断

**Files:**
- Modify: `packages/cli/src/impact/snapshot.ts`（登记每侧目录展开数，循环后对比）
- Modify: `packages/cli/src/impact/report.ts`（messages 表新增 `doc-dir-empty`）
- Test: `packages/cli/test/impact-docs-dir.test.ts`

**Interfaces:**
- Produces: 诊断码 `doc-dir-empty`（`file` 为规范化目录路径，`side` 为 `base`/`current` 各一条）。

- [ ] **Step 1: 写失败测试**

在 `packages/cli/test/impact-docs-dir.test.ts` 新增两个用例：

```ts
it('两侧目录条目都展开为空时给出诊断', async () => {
  const { root, git } = await repo();
  await put(root, '.crosscheck/config.yaml', 'requirementsDocs: [dcos/]');
  git('add', '.'); git('commit', '-m', '初始');
  const { code, report } = await analyze(root);
  expect(code).toBe(2);
  expect(report.changes).toEqual([]);
  expect(report.diagnostics.filter((d) => d.code === 'doc-dir-empty').map((d) => d.side).sort()).toEqual(['base', 'current']);
});

it('目录只在一侧登记或只在一侧为空时不诊断', async () => {
  const { root, git } = await repo();
  await put(root, '.crosscheck/config.yaml', 'requirementsDocs: [docs/]');
  git('add', '.'); git('commit', '-m', '初始');
  await put(root, 'docs/x.md', '新'); git('add', 'docs/x.md');
  const { code, report } = await analyze(root);
  expect(code).toBe(0);
  expect(report.diagnostics.some((d) => d.code === 'doc-dir-empty')).toBe(false);
});
```

- [ ] **Step 2: 运行确认失败**

Run: `pnpm vitest run packages/cli/test/impact-docs-dir.test.ts`
Expected: 第一个用例 FAIL（退出码 0、无诊断）；第二个用例本身应当 PASS（守护行为）。

- [ ] **Step 3: 实现**

`packages/cli/src/impact/snapshot.ts`，在两侧展开循环之前声明：

```ts
  const dirExpansions = { base: new Map<string, number>(), current: new Map<string, number>() };
```

展开循环的目录分支在展开成功后登记（保持 Task 3 的 `entry` 形态）：

```ts
      if (parseDocEntry(entry).directory) {
        expandingDir = parseDocEntry(entry).path;
        try { files = await expandRequirementDocs([entry], lister, signal, { allowEmpty: true }); dirExpansions[side].set(expandingDir, files.length); }
        catch (e) { abort(); if (e instanceof ImpactHostError) throw e; if (e instanceof ProjectHostError) throw new ImpactHostError('需求文档目录读取失败'); diag(snap, 'restricted-input', '', '需求文档目录无法展开或超过上限'); continue; }
      } else files = [entry];
```

两侧循环结束之后（`await git.populate([...docs])` 之前）插入对比：

```ts
  // 目录写错（如 dcos/）在两侧都展开为空时给诊断；只在一侧登记或为空可能只是新增的合法空目录。
  for (const [dir, baseCount] of dirExpansions.base) {
    if (baseCount === 0 && dirExpansions.current.get(dir) === 0) {
      diag(base, 'doc-dir-empty', dir, '需求文档目录没有展开出任何文件，请检查路径');
      diag(current, 'doc-dir-empty', dir, '需求文档目录没有展开出任何文件，请检查路径');
    }
  }
```

`packages/cli/src/impact/report.ts` 的 `messages` 表在 `doc-dir-incomplete` 后新增：

```ts
  'doc-dir-empty': '需求文档目录没有展开出任何文件，请检查路径',
```

- [ ] **Step 4: 运行测试确认通过**

Run: `pnpm vitest run packages/cli/test/impact-docs-dir.test.ts packages/cli/test/impact.test.ts`
Expected: 全部 PASS。

- [ ] **Step 5: 提交**

```bash
git add packages/cli/src/impact/snapshot.ts packages/cli/src/impact/report.ts packages/cli/test/impact-docs-dir.test.ts
git commit -m "fix(impact): 两侧需求文档目录都展开为空时给出诊断

Co-Authored-By: Claude Code <noreply@anthropic.com>"
```

---

### Task 5: A6 — 每侧共享 100 文件上限

**Files:**
- Modify: `packages/cli/src/impact/snapshot.ts`（每侧文件计数器 + 上限诊断）
- Modify: `packages/cli/src/impact/report.ts`（messages 表新增 `doc-file-limit`）
- Test: `packages/cli/test/impact-docs-dir.test.ts`

**Interfaces:**
- Produces: 诊断码 `doc-file-limit`（`file` 为触发上限时正在处理的条目路径）。与 `reqs` 的全量合计口径一致：按侧去重合计 100 个（显式文件与目录展开合计）。

- [ ] **Step 1: 写失败测试**

在 `packages/cli/test/impact-docs-dir.test.ts` 新增两个用例：

```ts
it('两个目录合计超过 100 个文件时给出诊断并停止展开', async () => {
  const { root, git } = await repo();
  await put(root, '.crosscheck/config.yaml', 'requirementsDocs: [d1/, d2/]');
  await Promise.all([
    ...Array.from({ length: 60 }, (_, i) => put(root, `d1/a-${i}.md`, '一')),
    ...Array.from({ length: 60 }, (_, i) => put(root, `d2/b-${i}.md`, '二')),
  ]);
  git('add', '.'); git('commit', '-m', '初始');
  const { code, report } = await analyze(root);
  expect(code).toBe(2);
  expect(report.diagnostics.some((d) => d.code === 'doc-file-limit' && d.side === 'base')).toBe(true);
  expect(report.diagnostics.some((d) => d.code === 'doc-file-limit' && d.side === 'current')).toBe(true);
});

it('单目录恰好 100 个文件时不诊断', async () => {
  const { root, git } = await repo();
  await put(root, '.crosscheck/config.yaml', 'requirementsDocs: [d1/]');
  await Promise.all(Array.from({ length: 100 }, (_, i) => put(root, `d1/a-${i}.md`, '一')));
  git('add', '.'); git('commit', '-m', '初始');
  const { code, report } = await analyze(root);
  expect(code).toBe(0);
  expect(report.complete).toBe(true);
});
```

- [ ] **Step 2: 运行确认失败**

Run: `pnpm vitest run packages/cli/test/impact-docs-dir.test.ts`
Expected: 第一个用例 FAIL（退出码 0、无诊断——这正是 A6 描述的口径不一致）；第二个用例 PASS。

- [ ] **Step 3: 实现**

`packages/cli/src/impact/snapshot.ts`，在两侧展开循环之前声明：

```ts
  // 与 reqs 一致：上限按每侧全部条目去重合计，而不是按单个目录条目计算。
  const MAX_DOC_FILES = 100;
  const docFiles = { base: new Set<string>(), current: new Set<string>() };
```

展开循环的文件处理改为（替换现有 `for (const file of files)` 循环体开头，合并原先重复的 `normalize` 计算）：

```ts
      for (const file of files) {
        const normalized = normalize(file);
        if (!docFiles[side].has(normalized) && docFiles[side].size >= MAX_DOC_FILES) { diag(snap, 'doc-file-limit', entry, '需求文档超过 100 个文件上限'); break docs; }
        docFiles[side].add(normalized);
        if (!validPath(file)) {
          if (snap.diagnostics.length >= MAX_FILES) { fileLimit(); break docs; }
          diag(snap, 'restricted-input', '', '需求文档路径不安全'); continue;
        }
        if (!normalized) { diag(snap, 'restricted-input', '', '需求文档路径不安全'); continue; }
        if (!admit(normalized)) break docs;
        declaredDocs[side].add(normalized); docs.add(normalized);
      }
```

`packages/cli/src/impact/report.ts` 的 `messages` 表在 `doc-dir-empty` 后新增：

```ts
  'doc-file-limit': '需求文档超过 100 个文件上限',
```

- [ ] **Step 4: 运行测试确认通过**

Run: `pnpm vitest run packages/cli/test/impact-docs-dir.test.ts packages/cli/test/impact.test.ts`
Expected: 全部 PASS。

- [ ] **Step 5: 提交**

```bash
git add packages/cli/src/impact/snapshot.ts packages/cli/src/impact/report.ts packages/cli/test/impact-docs-dir.test.ts
git commit -m "fix(impact): 需求文档 100 个文件上限按每侧合计

Co-Authored-By: Claude Code <noreply@anthropic.com>"
```

---

### Task 6: A4 — 笔记来源的范围变化提醒

**Files:**
- Modify: `packages/core/src/impact/analyze.ts:102`（config 判断之外补充笔记来源判断）
- Test: `packages/cli/test/impact-docs-dir.test.ts`

**Interfaces:**
- Consumes: 快照 `nodes` 中 `kind === 'config'` 节点的 `value.requirementsDocs`（`ProjectConfigSchema` 解析结果）。
- Produces: advisory 文案 `需求文档范围发生变化，请复核条款范围。`（与现有 config 路径同文案）。

- [ ] **Step 1: 写失败测试**

在 `packages/cli/test/impact-docs-dir.test.ts` 新增两个用例：

```ts
it('清单来自笔记时，笔记变化也提醒需求文档范围', async () => {
  const { root, git } = await repo();
  await put(root, '.crosscheck/config.yaml', 'requirementsDocs: []');
  await put(root, '.crosscheck/notes.md', '# 笔记\n\n## 需求文档\n\n- `docs/` 需求\n');
  await put(root, 'docs/a.md', '甲');
  git('add', '.'); git('commit', '-m', '初始');
  await put(root, '.crosscheck/notes.md', '# 笔记更新\n\n## 需求文档\n\n- `docs/` 需求\n');
  const { report } = await analyze(root);
  expect(report.advisories).toContain('需求文档范围发生变化，请复核条款范围。');
});

it('config 提供清单时，笔记变化不提醒需求文档范围', async () => {
  const { root, git } = await repo();
  await put(root, '.crosscheck/config.yaml', 'requirementsDocs: [docs/a.md]');
  await put(root, '.crosscheck/notes.md', '# 笔记');
  await put(root, 'docs/a.md', '甲');
  git('add', '.'); git('commit', '-m', '初始');
  await put(root, '.crosscheck/notes.md', '# 笔记更新');
  const { report } = await analyze(root);
  expect(report.advisories).not.toContain('需求文档范围发生变化，请复核条款范围。');
});
```

- [ ] **Step 2: 运行确认失败**

Run: `pnpm vitest run packages/cli/test/impact-docs-dir.test.ts`
Expected: 第一个用例 FAIL（无该 advisory）；第二个用例 PASS。

- [ ] **Step 3: 实现**

`packages/core/src/impact/analyze.ts`，在现有 config 判断（现第 102 行）之后新增：

```ts
    // 清单来自笔记（该侧 config 的 requirementsDocs 为空）时，笔记变化同样意味着需求文档范围可能变化。
    if (changes.some((change) => change.key === 'notes:project') && [base, current].some((snap) => {
      const value = snap.nodes.find((node) => node.kind === 'config')?.value as { requirementsDocs?: string[] } | undefined;
      return !value?.requirementsDocs?.length;
    })) advise('需求文档范围发生变化，请复核条款范围。');
```

（advisory 在 `report.ts` 投影时经 `unique()` 去重，与 config 路径同时触发不会重复出现。）

- [ ] **Step 4: 运行测试确认通过**

Run: `pnpm vitest run packages/cli/test/impact-docs-dir.test.ts packages/cli/test/impact.test.ts`
Expected: 全部 PASS。

- [ ] **Step 5: 提交**

```bash
git add packages/core/src/impact/analyze.ts packages/cli/test/impact-docs-dir.test.ts
git commit -m "fix(impact): 笔记来源的需求文档范围变化也给出提醒

Co-Authored-By: Claude Code <noreply@anthropic.com>"
```

---

### Task 7: 收尾 — 更新延期项清单并全量验证

**Files:**
- Modify: `docs/superpowers/2026-11-22-requirement-docs-deferred-items.md`

**Interfaces:** 无代码接口；文档状态更新。

- [ ] **Step 1: 更新延期项清单**

在 `docs/superpowers/2026-11-22-requirement-docs-deferred-items.md`：

1. 头部“状态”行改为：`状态：A1–A6 与 B2 已于 2026-11-28 处理（见 docs/superpowers/specs/2026-11-28-impact-deferred-fixes-design.md），其余仍未处理，仅作记录`。
2. 在 A 表中给 A1–A6 每行“问题”前加 `（已处理）`，并从 B 表给 B2 加同样标记。
3. 在文末“已处理”小节追加说明：

```markdown
- A1–A6 与 B2 已随 2026-11-28 的修复处理：宿主类目录读取故障上抛（退出码 3）、目录展开不完整/两侧为空/超 100 个文件的诊断、磁盘大小写校正与笔记来源的范围变化提醒。设计见 `docs/superpowers/specs/2026-11-28-impact-deferred-fixes-design.md`。
```

- [ ] **Step 2: 全量验证**

Run:
```bash
pnpm test
pnpm typecheck
pnpm build
```
Expected: 三条命令全部通过。若 `pnpm test` 出现与本计划无关的既有失败，如实记录并单独报告，不顺手修改。

- [ ] **Step 3: 提交**

```bash
git add docs/superpowers/2026-11-22-requirement-docs-deferred-items.md
git commit -m "docs: 记录 impact 延期项 A1-A6 与 B2 已处理

Co-Authored-By: Claude Code <noreply@anthropic.com>"
```

---

## Self-Review 结论

- **Spec 覆盖：** A1→Task 2，A2+B2→Task 1，A3→Task 4，A4→Task 6，A5→Task 3，A6→Task 5，收尾（延期清单更新、全量验证）→Task 7。设计文档“测试”要求逐项落在对应任务。
- **占位符：** 无 TBD/TODO；所有代码步骤给出完整代码。
- **类型一致性：** `ProjectHostError` 在 Task 1 定义并由 Task 1 内两个调用方消费；诊断码 `doc-dir-incomplete`/`doc-dir-empty`/`doc-file-limit` 与 `report.ts` messages 表逐任务对应；`correctCase` 仅在 Task 3/4 的 `snapshot.ts` 内部使用，签名一致。
- **已知取舍（来自设计确认）：** A6 用每侧共享计数器而非合并调用（保留单条目错误粒度）；A5 校正失败静默保留原路径；大小写测试依赖大小写不敏感文件系统。
