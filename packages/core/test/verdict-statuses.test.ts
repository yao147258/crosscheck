import { describe, expect, it } from 'vitest';
import { SEVERITY, exitCodeFor, worstStatus } from '../src/verdict/consensus';

describe('7 态状态集', () => {
  it('severity 排序：PASS < UNCLEAR/UNRESOLVED < DISPUTED < ERROR < FAIL/BLOCKED', () => {
    expect(SEVERITY.PASS).toBeLessThan(SEVERITY.UNRESOLVED);
    expect(SEVERITY.UNRESOLVED).toBe(SEVERITY.UNCLEAR);
    expect(SEVERITY.UNRESOLVED).toBeLessThan(SEVERITY.DISPUTED);
    expect(SEVERITY.DISPUTED).toBeLessThan(SEVERITY.ERROR);
    expect(SEVERITY.ERROR).toBeLessThan(SEVERITY.FAIL);
    expect(SEVERITY.FAIL).toBe(SEVERITY.BLOCKED);
  });
  it('worstStatus 归约包含新状态', () => {
    expect(worstStatus(['PASS', 'UNRESOLVED'])).toBe('UNRESOLVED');
    expect(worstStatus(['PASS', 'ERROR', 'UNRESOLVED'])).toBe('ERROR');
    expect(worstStatus(['PASS', 'FAIL', 'ERROR'])).toBe('FAIL');
  });
  it('退出码契约不变：仅 FAIL 为 1，其余非 PASS 为 2', () => {
    expect(exitCodeFor(['PASS'])).toBe(0);
    expect(exitCodeFor(['FAIL'])).toBe(1);
    expect(exitCodeFor(['PASS', 'UNRESOLVED'])).toBe(2);
    expect(exitCodeFor(['PASS', 'ERROR'])).toBe(2);
  });
});
