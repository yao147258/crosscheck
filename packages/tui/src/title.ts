/** 终端标签标题与进度状态。
 *
 * 标题用 OSC 0 设置，进度用 OSC 9;4（ConEmu 进度协议）：Windows Terminal 等终端会把
 * 进度状态渲染成标签上的彩色指示（运行中动态、失败红色、完成主题色）。标题文本本身
 * 无法着色，因此状态符号同时写进标题，供不支持进度协议的终端识别。
 */

/** 与界面转圈共用同一组帧；取 BMP 几何/盲文符号，避免 terminal emoji 宽度不一致。 */
export const SPINNER_FRAMES = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'] as const;

export type SessionTitleState = 'idle' | 'running' | 'done' | 'failed';

/** 标签标题每 4 个界面 tick（约 480ms）换一帧，避免高频改写标签。 */
const TITLE_FRAMES_PER_TICK = 4;

const SESSION_NAME = 'Crosscheck';

type TitleStream = Pick<NodeJS.WriteStream, 'isTTY' | 'write'>;

const oscTitle = (text: string) => `\x1b]0;${text}\x07`;
/** OSC 9;4;<state>;<progress>：0 清除、1 正常、2 错误、3 不确定进度。 */
const oscProgress = (state: 0 | 1 | 2 | 3, progress: number) => `\x1b]9;4;${state};${progress}\x07`;

export function sessionTitle(state: SessionTitleState, tick: number): string {
  switch (state) {
    case 'running': {
      const frame = Math.floor(tick / TITLE_FRAMES_PER_TICK) % SPINNER_FRAMES.length;
      return `${SPINNER_FRAMES[frame]} ${SESSION_NAME}`;
    }
    case 'done': return `✓ ${SESSION_NAME}`;
    case 'failed': return `✗ ${SESSION_NAME}`;
    default: return SESSION_NAME;
  }
}

export function sessionProgress(state: SessionTitleState): string {
  switch (state) {
    case 'running': return oscProgress(3, 0);
    case 'done': return oscProgress(1, 100);
    case 'failed': return oscProgress(2, 0);
    default: return oscProgress(0, 0);
  }
}

export interface TitleContext {
  busy: boolean;
  btwRunning: boolean;
  /** 审核、环境询问等接管界面期间冻结标题：返回 undefined 表示本次不写入。 */
  suspended: boolean;
  outcome?: 'done' | 'failed';
}

/** 由会话界面状态推导标签状态；接管界面期间保持原样。 */
export function currentTitleState({ busy, btwRunning, suspended, outcome }: TitleContext): SessionTitleState | undefined {
  if (suspended) return undefined;
  if (busy || btwRunning) return 'running';
  return outcome ?? 'idle';
}

/** 非 TTY（管道、测试）不写任何转义序列，避免污染输出。 */
export function writeTerminalTitle(state: SessionTitleState, tick: number, stream: TitleStream = process.stdout): void {
  if (!stream.isTTY) return;
  stream.write(`${oscTitle(sessionTitle(state, tick))}${sessionProgress(state)}`);
}

/** 退出会话时清空标题并移除进度指示，终端回退到默认标签名。 */
export function restoreTerminalTitle(stream: TitleStream = process.stdout): void {
  if (!stream.isTTY) return;
  stream.write(`${oscTitle('')}${oscProgress(0, 0)}`);
}
