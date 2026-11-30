import { APICallError } from 'ai';
import { estimateTokens, outputTokenLimitForEstimate, SAFETY_MARGIN } from '@crosscheck/models';
import { type ContextTurn } from './chat-context';

/** 输入估算达到候选窗口该比例时触发压缩；80% 是触发线，不是拒绝线。 */
export const COMPACTION_THRESHOLD = 0.8;
/** 压缩时保留在有效上下文中的近期完整轮次对数（写死的简单规则，不做动态调节）。 */
export const KEEP_RECENT_PAIRS = 4;
/** 压缩请求的输出预留：摘要正文的上界。 */
export const COMPACTION_OUTPUT_RESERVE = 4_096;

/** 输入达到候选窗口 80% 时需要先压缩。 */
export function needsCompaction(estimate: number, contextWindow: number): boolean {
  return estimate >= contextWindow * COMPACTION_THRESHOLD;
}

/** 压缩提示词：固定模板，要求保留用户目标、决策与未解决事项，旧快照数字不当作当前状态。 */
export function buildCompactionPrompt(previous: string | undefined, turns: readonly ContextTurn[]): string {
  const transcript = turns.map(turn => `${turn.role === 'user' ? '用户' : '助手'}：${turn.content}`).join('\n');
  return [
    '请把以下项目测试助手的较早对话与前次摘要合成为一段更短的摘要。保留：用户目标、已做出的决策、未解决事项和继续对话所需的必要上下文；历史消息中的项目状态数字是当时快照，不代表当前状态。只输出摘要正文，不要附加说明。',
    '',
    '前次摘要：',
    previous ?? '（无）',
    '',
    '较早对话：',
    transcript,
  ].join('\n');
}

/**
 * 压缩有效上下文：保留最近 KEEP_RECENT_PAIRS 对完整轮次，较旧对话与前次摘要合成为新摘要。
 * 分段压缩：单段请求受窗口约束（预留输出与安全余量），前段摘要滚动前传。
 * 无法压缩（近期轮次已占满）时抛出不可重试错误，不静默截断。
 */
export async function compactContext(options: {
  summary?: string; turns: readonly ContextTurn[]; window: number;
  summarize: (prompt: string, signal: AbortSignal) => Promise<string>; signal: AbortSignal;
}): Promise<{ summary: string; coversTo: number }> {
  const { summary, turns, window, summarize, signal } = options;
  const old = turns.slice(0, Math.max(0, turns.length - KEEP_RECENT_PAIRS * 2));
  if (!old.length) {
    // 确定性失败按不可重试的 APICallError 抛出，避免备用模型与退避重试白付时间。
    throw new APICallError({
      message: '近期对话已占满上下文预算，无法通过压缩腾出空间；请 /clear 开始新会话，或调大模型引用的窗口（如 model[1M]）',
      url: '', requestBodyValues: {}, isRetryable: false,
    });
  }
  signal.throwIfAborted();
  const coversTo = old.at(-1)!.begin;
  // 分段预算：窗口减安全余量与摘要输出预留；分段大小按消息内容粗估。
  const budget = window - SAFETY_MARGIN - COMPACTION_OUTPUT_RESERVE;
  const chunks: ContextTurn[][] = [];
  let current: ContextTurn[] = [];
  let currentEstimate = 0;
  for (const turn of old) {
    const estimate = estimateTokens([turn.content]);
    if (current.length && currentEstimate + estimate > budget) {
      chunks.push(current);
      current = [];
      currentEstimate = 0;
    }
    current.push(turn);
    currentEstimate += estimate;
  }
  if (current.length) chunks.push(current);
  let running = summary;
  for (const chunk of chunks) {
    const prompt = buildCompactionPrompt(running, chunk);
    // 每段请求自身必须满足窗口：空间不足直接抛不可重试错误。
    outputTokenLimitForEstimate(window, estimateTokens([prompt]));
    running = await summarize(prompt, signal);
    signal.throwIfAborted();
  }
  return { summary: running!, coversTo };
}
