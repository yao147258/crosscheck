import type { BudgetLimits } from '../schema/config';

/** 单个用例的步数 / token / 时长预算；tokens 或 minutes 为 null 表示该项不设上限，且内部不使用其他"无限"表示。 */
export class BudgetTracker {
  private steps = 0;
  private tokens = 0;
  private readonly startedAt: number;

  constructor(
    private readonly limits: BudgetLimits,
    private readonly now: () => number = Date.now,
    /** 子账本的父账本：记录同时计入，父耗尽时子同样耗尽 */
    private readonly parent?: BudgetTracker,
  ) {
    this.startedAt = now();
  }

  recordStep(): void {
    this.steps++;
    this.parent?.recordStep();
  }

  recordTokens(n: number): void {
    this.tokens += n;
    this.parent?.recordTokens(n);
  }

  /** 已耗尽时返回原因，否则返回 null */
  exhausted(): string | null {
    const { steps, tokens, minutes } = this.limits;
    if (this.steps >= steps) return `步数预算耗尽（${this.steps}/${steps}）`;
    if (tokens !== null && this.tokens >= tokens) return `token 预算耗尽（${this.tokens}/${tokens}）`;
    if (minutes !== null && this.now() - this.startedAt >= minutes * 60_000) return `时长预算耗尽（${minutes} 分钟）`;
    return this.parent?.exhausted() ?? null;
  }

  /** 剩余时长（毫秒），不会为负；不限时返回 Infinity。取整避免 AbortSignal.timeout 等 API 要求整数而偶发崩溃 */
  remainingMs(): number {
    const { minutes } = this.limits;
    const own = minutes === null ? Infinity : Math.max(0, Math.round(minutes * 60_000 - (this.now() - this.startedAt)));
    return this.parent ? Math.min(own, this.parent.remainingMs()) : own;
  }

  /**
   * 单次调用结束后的超额检查：token 已用超过上限，或已用时长超过上限（不检查步数，
   * 步数只在每轮开始时用 exhausted() 检查）。token 用严格大于：恰好用完预算的单次
   * 调用（如 executor 合法 finish 恰好耗尽）结果仍应被采信，耗尽判定由 exhausted()
   * 的等值检查负责（含 resume() 预扣恰好达上限的场景）。
   */
  overrun(): string | null {
    const { tokens, minutes } = this.limits;
    if (tokens !== null && this.tokens > tokens) return `token 预算耗尽（${this.tokens}/${tokens}）`;
    if (minutes !== null && this.now() - this.startedAt > minutes * 60_000) return `时长预算耗尽（${minutes} 分钟）`;
    return this.parent?.overrun() ?? null;
  }

  /** 剩余步数、token、时长，均不为负；子账本同时受父账本约束。不限 token 或不限时时对应剩余值为 Infinity。 */
  remaining(): { steps: number; tokens: number; ms: number } {
    const own = { steps: Math.max(0, this.limits.steps - this.steps), tokens: this.limits.tokens === null ? Infinity : Math.max(0, this.limits.tokens - this.tokens), ms: this.remainingMs() };
    if (!this.parent) return own;
    const up = this.parent.remaining();
    return { steps: Math.min(own.steps, up.steps), tokens: Math.min(own.tokens, up.tokens), ms: own.ms };
  }

  /** 派生子账本：上限取 cap 与剩余额度×share 的较小值，保证父代理留有收尾额度。父账本不限 token/时长且未指定对应 cap 时，子账本同样不限。 */
  child(cap: Partial<BudgetLimits> = {}, share = 0.5): BudgetTracker {
    if (!(share > 0 && share <= 1)) throw new Error('子预算比例必须在 (0, 1] 内');
    const r = this.remaining();
    const derived = cap.minutes ?? (r.ms === Infinity ? null : (r.ms * share) / 60_000);
    const derivedTokens = cap.tokens ?? (r.tokens === Infinity ? null : Math.floor(r.tokens * share));
    const limits: BudgetLimits = {
      steps: Math.max(1, Math.min(cap.steps ?? Infinity, Math.floor(r.steps * share))),
      tokens: derivedTokens === null ? null : Math.max(1, derivedTokens),
      minutes: derived !== null && Number.isFinite(derived) ? derived : null,
    };
    return new BudgetTracker(limits, this.now, this);
  }

  /** 从检查点恢复：预扣已消耗的 steps/tokens；时长从现在重新起算（时间不可转移），null 保持不限时。 */
  static resume(limits: BudgetLimits, snapshot: { steps: number; tokens: number }, now?: () => number, parent?: BudgetTracker): BudgetTracker {
    const tracker = new BudgetTracker(limits, now, parent);
    tracker.steps = Math.max(0, Math.floor(snapshot.steps));
    tracker.tokens = Math.max(0, Math.floor(snapshot.tokens));
    return tracker;
  }

  snapshot(): { steps: number; tokens: number; elapsedMs: number } {
    return { steps: this.steps, tokens: this.tokens, elapsedMs: this.now() - this.startedAt };
  }
}
