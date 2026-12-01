import { CaseIdSchema, isModuleFileName, isModuleName, normalizeModuleName, ProfileNameSchema, type ProfileFile } from '@crosscheck/core';

export type Command = 'init' | 'profile' | 'reqs' | 'plan' | 'review' | 'run' | 'report' | 'impact';
export type ReviewView = 'notes' | 'profile' | 'clauses' | 'cases' | 'results';
export interface CliArgs {
  command: Command | 'help' | 'session';
  project: string;
  environment?: string;
  modules?: string[];
  caseIds?: string[];
  resume?: string | true;
  runId?: string;
  open: boolean;
  view?: ReviewView;
  openapi?: string[];
  refresh?: boolean;
  diagnostic?: boolean;
  since?: string;
  json?: boolean;
  only?: ProfileFile[];
}

export const HELP = `Crosscheck 本地验收 CLI（Node >=22.12）
  crosscheck（无参数：进入交互会话，stdin/stdout 均须为 TTY）
  crosscheck run [--module <id>]... [--case <id>]... [--resume [runId]] [--project <目录>] [--environment <名称>] [--open]
  crosscheck report <runId> [--project <目录>] [--open]
  crosscheck impact [--since <commit>] [--json] [--project <目录>]
  crosscheck --help
init、profile、reqs、plan、review 仅在交互会话中可用：进入会话后使用 /init、/profile、/reqs、/plan、/review。
会话支持 /init /profile /reqs /plan /review /run /report /impact /btw /status /usage /sessions /resume /help /clear /exit；输入以 / 开头时显示命令提示，Tab 补全所选命令；命令失败显示退出码但不结束会话。
/btw <问题> 基于当前对话追问一次：问答不进入主上下文与会话存档，执行中也可提交且不中断主操作；Ctrl+C 优先取消旁支提问。
/sessions 列出启动项目的历史会话；/resume <UUID> 恢复指定会话，无参数时交互选择会话（↑/↓ 选择，Enter 恢复，Esc 取消），不自动恢复。
/usage 查看启动项目累计；/usage --session [UUID] 查询当前或指定会话。/clear 开启新会话，不删除旧会话或用量记录。
会话聊天会在发送与保存前脱敏，可能改变文字含义；脱敏不保证覆盖所有秘密。
普通文本使用 planner 模型和当前项目只读摘要，模型无工具；审核仍须人工确认。
/init 生成并自动确认笔记，生成七份画像，自动确认来源核验通过的 api-catalog 与 pages，其余画像进入 review 由人确认；/profile 可单独重跑画像；/reqs、/plan 只写草稿，条款与用例只能在 review 中由人确认。
编辑使用 VISUAL 或 EDITOR 指定的编辑器，确认人取 CROSSCHECK_REVIEWER 或系统用户名。
run 中重复 module/case 各自为集合，两类筛选取交集。未知/空选择不视为通过。
report 仅读取历史快照与真实证据，离线重建 JSON/JUnit/HTML。
impact 默认 --since HEAD，仅比较已解析提交与当前磁盘，不调用模型、不写入或确认工件；完整分析退出 0，缺口或取消退出 2，宿主错误退出 3。确定依赖不表示必然失败，未发现关联不保证无影响。
AI 可按需使用 Playwright Chromium 操作测试页面（需安装 Chromium）；HTTP-only 不启动浏览器。
--open 仅打开系统默认浏览器查看报告；测试浏览器不提供网络隔离保证。
退出码：0 成功/全 PASS；1 含 FAIL（疑似 bug 待人工）；2 阻断/不确定/空/中断/参数错误/门禁未满足；3 宿主错误优先。`;

const COMMANDS: readonly Command[] = ['init', 'profile', 'reqs', 'plan', 'review', 'run', 'report', 'impact'];
const FLAGS: Record<Command, readonly string[]> = {
  init: ['--refresh', '--diagnostic', '--openapi', '--project'],
  profile: ['--openapi', '--project'],
  reqs: ['--module', '--project'],
  plan: ['--module', '--project'],
  review: ['--module', '--run', '--project'],
  run: ['--module', '--case', '--resume', '--project', '--environment', '--open'],
  report: ['--project', '--open'],
  impact: ['--since', '--json', '--project'],
};
const REPEATABLE: Record<Command, readonly string[]> = {
  init: ['--openapi'], profile: ['--openapi'], run: ['--module', '--case'], reqs: [], plan: [], review: [], report: [], impact: [],
};
const VIEWS: readonly ReviewView[] = ['notes', 'profile', 'clauses', 'cases', 'results'];
const RUN_ID = /^\d{8}T\d{9}Z-[a-f0-9]{32}$/;
export function parseArgs(args: string[]): CliArgs {
  if (args.length === 0) return { command: 'session', project: process.cwd(), open: false };
  if (args.length === 1 && ['--help', '-h', 'help'].includes(args[0]!)) return { command: 'help', project: process.cwd(), open: false };
  const command = args[0] as Command;
  if (!COMMANDS.includes(command)) throw new Error('请选择 run、report 或 impact，或无参数进入交互会话；init、profile、reqs、plan、review 仅在交互会话中使用；使用 --help 查看参数');
  const result: CliArgs = { command, project: process.cwd(), open: false, ...(command === 'impact' ? { since: 'HEAD', json: false } : {}) };
  const seen = new Set<string>();
  let index = 1;
  if (command === 'report') {
    result.runId = args[index++];
    if (!result.runId || !RUN_ID.test(result.runId)) throw new Error('report 需要合法的 runId');
  }
  if (command === 'review' && args[index] !== undefined && !args[index]!.startsWith('--')) {
    const view = args[index++] as ReviewView;
    if (!VIEWS.includes(view)) throw new Error('review 视图只能是 notes、profile、clauses、cases 或 results');
    result.view = view;
  }
  while (index < args.length) {
    const flag = args[index++]!;
    if (!FLAGS[command].includes(flag)) throw new Error(`未知或不适用于 ${command} 的参数：${flag}`);
    if (seen.has(flag) && !REPEATABLE[command].includes(flag)) throw new Error(`单值参数不能重复：${flag}`);
    seen.add(flag);
    if (flag === '--json') { result.json = true; continue; }
    if (flag === '--refresh') { result.refresh = true; continue; }
    if (flag === '--diagnostic') { result.diagnostic = true; continue; }
    if (flag === '--open') { result.open = true; continue; }
    if (flag === '--resume' && (!args[index] || args[index]!.startsWith('--'))) { result.resume = true; continue; }
    const value = args[index++];
    if (!value || value.startsWith('--')) throw new Error(`参数缺少非空值：${flag}`);
    switch (flag) {
      case '--module': {
        const name = normalizeModuleName(value);
        // reqs/plan 的模块名会作为条款/用例 ID 前缀，不允许连字符；run/review 沿用可含连字符的历史选择语义。
        const valid = command === 'reqs' || command === 'plan' ? isModuleName(name) : isModuleFileName(name);
        if (!valid) throw new Error(`模块名不合法：${value}`);
        (result.modules ??= []).push(name);
        break;
      }
      case '--case':
        if (!CaseIdSchema.safeParse(value).success) throw new Error(`用例标识不合法：${value}`);
        (result.caseIds ??= []).push(value);
        break;
      case '--environment':
        if (!ProfileNameSchema.safeParse(value).success) throw new Error(`环境名称不合法：${value}`);
        result.environment = value;
        break;
      case '--project': result.project = value; break;
      case '--since': result.since = value; break;
      case '--resume': result.resume = value; break;
      case '--run':
        if (!RUN_ID.test(value)) throw new Error(`运行标识不合法：${value}`);
        result.runId = value;
        break;
      case '--openapi': (result.openapi ??= []).push(value); break;
    }
  }
  if ((command === 'reqs' || command === 'plan') && !result.modules?.length) throw new Error(`${command} 需要 --module`);
  if (result.modules) result.modules = [...new Set(result.modules)];
  if (result.caseIds) result.caseIds = [...new Set(result.caseIds)];
  if (result.openapi) result.openapi = [...new Set(result.openapi)];
  return result;
}
