import { APICallError, type LanguageModel } from 'ai';
import { reportProgress } from './progress';
import type { ModelCandidate } from './resolve';

export interface ResilienceOptions {
  /** 每个模型的重试次数（不含首次），默认 3 */
  retries?: number;
  /** 首次退避时长，之后每次翻倍，默认 500ms */
  baseDelayMs?: number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  /** 中止信号：已中止或在退避等待期间中止，都会立即结束重试并抛出 */
  signal?: AbortSignal;
  onFallback?: (from: string, to: string, err: unknown) => void;
  /** 模型请求失败观察；回调异常不影响容错流程。 */
  onAttemptError?: (event: { ref: string; attempt: number; error: unknown; retryable: boolean }) => void;
}

/** 默认退避等待：响应 signal，中止时立即结束等待（不等到超时） */
export const waitForRetry = (ms: number, signal?: AbortSignal): Promise<void> =>
  new Promise<void>((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const finish = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', finish);
      resolve();
    };
    const timer = setTimeout(finish, ms);
    signal?.addEventListener('abort', finish, { once: true });
  });

type ErrorClass = 'abort' | 'non-retryable' | 'retryable';

/**
 * 错误分类：
 * - abort：err.name 为 AbortError/TimeoutError，或信号已中止 —— 立即抛出，不重试、不切换模型
 * - non-retryable：ai 包判定为不可重试的 APICallError（如 401/400）—— 跳过本模型剩余重试，直接切下一个候选
 * - retryable：其余情况（包含非 Error 抛出值）—— 指数退避后重试
 */
function classify(err: unknown, signal?: AbortSignal): ErrorClass {
  if (signal?.aborted) return 'abort';
  if (err instanceof Error && (err.name === 'AbortError' || err.name === 'TimeoutError')) return 'abort';
  if (APICallError.isInstance(err) && err.isRetryable === false) return 'non-retryable';
  return 'retryable';
}

/** 过载类错误的退避基数：过载窗口通常以十秒计，默认基数（500ms）的总等待扛不过去。 */
const OVERLOADED_BASE_DELAY_MS = 5_000;

/** 识别过载类错误：服务端明确过载（如 Anthropic 529、HTTP 503），或网关改写状态码后消息仍含 overloaded。 */
function isOverloadedError(err: unknown): boolean {
  if (!APICallError.isInstance(err)) return false;
  return err.statusCode === 529 || err.statusCode === 503 || /overloaded/i.test(err.message);
}

/** 依次尝试候选模型：每个模型指数退避重试，用尽后切换下一个 */
export async function callWithFallback<T>(
  chain: ModelCandidate[],
  fn: (model: LanguageModel, ref: string, candidate: ModelCandidate) => Promise<T>,
  opts: ResilienceOptions = {},
): Promise<{ value: T; ref: string; attempts: number }> {
  const { retries = 3, baseDelayMs = 500, sleep = waitForRetry, signal, onFallback } = opts;
  if (chain.length === 0) throw new Error('没有可用的模型');
  let attempts = 0;
  let lastErr: unknown;
  for (let c = 0; c < chain.length; c++) {
    const candidate = chain[c]!;
    const { ref, model } = candidate;
    for (let i = 0; i <= retries; i++) {
      signal?.throwIfAborted();
      attempts++;
      try {
        return { value: await fn(model, ref, candidate), ref, attempts };
      } catch (err) {
        const cls = classify(err, signal);
        try { opts.onAttemptError?.({ ref, attempt: i + 1, error: err, retryable: cls === 'retryable' }); } catch { /* 诊断不能改变模型容错行为。 */ }
        if (cls === 'abort') throw err;
        lastErr = err;
        if (cls === 'non-retryable') break; // 跳过本模型剩余重试，直接切下一个候选
        if (i < retries) {
          reportProgress(`模型 ${ref} 请求失败，第 ${i + 1} 次重试`);
          // 过载类错误用加长退避基数；显式配置更大的 baseDelayMs 时尊重配置。
          const base = isOverloadedError(err) ? Math.max(baseDelayMs, OVERLOADED_BASE_DELAY_MS) : baseDelayMs;
          await sleep(base * 2 ** i, signal);
          if (signal?.aborted) throw lastErr; // 退避期间中止：提前结束，不再重试
        }
      }
    }
    const next = chain[c + 1];
    if (next) {
      reportProgress(`模型 ${ref} 不可用，切换备用模型 ${next.ref}`);
      onFallback?.(ref, next.ref, lastErr);
    }
  }
  throw lastErr;
}
