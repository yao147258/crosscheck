import { describe, expect, it } from 'vitest';
import { BudgetTracker } from '../src/index';

describe('BudgetTracker', () => {
  const limits = { steps: 2, tokens: 100, minutes: 1 };

  it('未超出时返回 null', () => {
    const b = new BudgetTracker(limits, () => 0);
    b.recordStep();
    b.recordTokens(50);
    expect(b.exhausted()).toBeNull();
    expect(b.snapshot()).toEqual({ steps: 1, tokens: 50, elapsedMs: 0 });
  });

  it('步数用尽', () => {
    const b = new BudgetTracker(limits, () => 0);
    b.recordStep();
    b.recordStep();
    expect(b.exhausted()).toBe('步数预算耗尽（2/2）');
  });

  it('token 用尽', () => {
    const b = new BudgetTracker(limits, () => 0);
    b.recordTokens(100);
    expect(b.exhausted()).toBe('token 预算耗尽（100/100）');
  });

  it('时长用尽', () => {
    let t = 1000;
    const b = new BudgetTracker(limits, () => t);
    t += 60_000;
    expect(b.exhausted()).toBe('时长预算耗尽（1 分钟）');
  });

  it('remainingMs 返回剩余毫秒，用尽后不为负', () => {
    let t = 0;
    const b = new BudgetTracker(limits, () => t);
    expect(b.remainingMs()).toBe(60_000);
    t = 59_000;
    expect(b.remainingMs()).toBe(1_000);
    t = 70_000;
    expect(b.remainingMs()).toBe(0);
  });

  it('overrun：未超出时返回 null，且不检查步数', () => {
    const b = new BudgetTracker(limits, () => 0);
    b.recordStep();
    b.recordStep();
    b.recordTokens(50);
    expect(b.overrun()).toBeNull();
  });

  it('overrun：token 已用超过上限时返回原因', () => {
    const b = new BudgetTracker(limits, () => 0);
    b.recordTokens(101);
    expect(b.overrun()).toBe('token 预算耗尽（101/100）');
  });

  it('overrun：已用时长超过上限时返回原因', () => {
    let t = 0;
    const b = new BudgetTracker(limits, () => t);
    t = 60_001;
    expect(b.overrun()).toBe('时长预算耗尽（1 分钟）');
  });
});

describe('BudgetTracker.resume', () => {
  it('预扣 steps/tokens，时长重新起算', () => {
    const tracker = BudgetTracker.resume({ steps: 10, tokens: 1000, minutes: 5 }, { steps: 4, tokens: 600 });
    expect(tracker.snapshot()).toMatchObject({ steps: 4, tokens: 600 });
    expect(tracker.remaining()).toMatchObject({ steps: 6, tokens: 400 });
    expect(tracker.remainingMs()).toBeLessThanOrEqual(5 * 60_000);
    expect(tracker.exhausted()).toBeNull();
  });

  it('预扣达到上限时立即耗尽', () => {
    const tracker = BudgetTracker.resume({ steps: 4, tokens: 100, minutes: 5 }, { steps: 4, tokens: 100 });
    expect(tracker.exhausted()).toMatch(/步数预算耗尽/);
    // 恰好达上限不算 overrun（单次调用恰好用完预算的合法结果仍应被采信），立即耗尽由 exhausted() 判定
    expect(tracker.overrun()).toBeNull();
    const tokenOnly = BudgetTracker.resume({ steps: 10, tokens: 100, minutes: 5 }, { steps: 2, tokens: 100 });
    expect(tokenOnly.exhausted()).toMatch(/token 预算耗尽/);
  });
});

describe('BudgetTracker.minutes 为 null（不限时）', () => {
  const unlimited = { steps: 2, tokens: 100, minutes: null };

  it('时长再久也不触发 exhausted，步数预算仍然生效', () => {
    let t = 0;
    const b = new BudgetTracker(unlimited, () => t);
    t = 365 * 24 * 60 * 60_000;
    b.recordStep();
    b.recordStep();
    expect(b.exhausted()).toBe('步数预算耗尽（2/2）');
  });

  it('时长再久也不触发 overrun，token 预算仍然生效', () => {
    let t = 0;
    const b = new BudgetTracker(unlimited, () => t);
    t = 365 * 24 * 60 * 60_000;
    b.recordTokens(101);
    expect(b.overrun()).toBe('token 预算耗尽（101/100）');
  });

  it('remainingMs 与 remaining().ms 为 Infinity', () => {
    let t = 0;
    const b = new BudgetTracker(unlimited, () => t);
    t = 60_000;
    expect(b.remainingMs()).toBe(Infinity);
    expect(b.remaining()).toEqual({ steps: 2, tokens: 100, ms: Infinity });
  });

  it('resume 保持不限时', () => {
    const tracker = BudgetTracker.resume({ steps: 10, tokens: 1000, minutes: null }, { steps: 4, tokens: 600 });
    expect(tracker.remainingMs()).toBe(Infinity);
    expect(tracker.exhausted()).toBeNull();
  });
});

describe('BudgetTracker.tokens 为 null（不限 token）', () => {
  const unlimited = { steps: 2, tokens: null, minutes: 1 };

  it('token 再多也不触发 exhausted，步数预算仍然生效', () => {
    const b = new BudgetTracker(unlimited, () => 0);
    b.recordTokens(10_000_000);
    b.recordStep();
    b.recordStep();
    expect(b.exhausted()).toBe('步数预算耗尽（2/2）');
  });

  it('token 再多也不触发 overrun，时长预算仍然生效', () => {
    let t = 0;
    const b = new BudgetTracker(unlimited, () => t);
    b.recordTokens(10_000_000);
    t = 60_001;
    expect(b.overrun()).toBe('时长预算耗尽（1 分钟）');
  });

  it('remaining().tokens 为 Infinity，child() 派生子账本同样不限 token', () => {
    const b = new BudgetTracker(unlimited, () => 0);
    expect(b.remaining()).toEqual({ steps: 2, tokens: Infinity, ms: 60_000 });
    const child = b.child();
    expect(child.remaining().tokens).toBe(Infinity);
    // 子账本不限 token，但父账本记录仍计入
    child.recordTokens(10_000_000);
    expect(b.snapshot().tokens).toBe(10_000_000);
    expect(b.remaining().tokens).toBe(Infinity);
  });

  it('resume 保持不限 token', () => {
    const tracker = BudgetTracker.resume({ steps: 10, tokens: null, minutes: 5 }, { steps: 4, tokens: 600 });
    expect(tracker.remaining().tokens).toBe(Infinity);
    expect(tracker.exhausted()).toBeNull();
    expect(tracker.overrun()).toBeNull();
  });
});
