import { describe, expect, it } from 'vitest';
import { sanitizeProfileDraft } from '../src/sanitize';

describe('sanitizeProfileDraft', () => {
  it('业务命名含敏感词的条目保留，不再整条删除', () => {
    const value = { pages: { admin_reset_password: { path: '/reset-password', description: '重置密码页' } } };
    expect(sanitizeProfileDraft(value, (s) => s)).toEqual(value);
  });

  it('键名包含已知密钥的条目整条剔除', () => {
    const value = { pages: { 'fixture-key': { path: '/x', description: 'x' }, ok: { path: '/y', description: 'y' } } };
    const redact = (s: string) => (s.includes('fixture-key') ? '[REDACTED]' : s);
    expect(sanitizeProfileDraft(value, redact)).toEqual({ pages: { ok: { path: '/y', description: 'y' } } });
  });

  it('字符串值做行级文本脱敏', () => {
    expect(sanitizeProfileDraft({ description: 'authorization: Bearer abc' }, (s) => s))
      .toEqual({ description: 'authorization: [已隐藏]' });
  });
});
