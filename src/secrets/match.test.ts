import { describe, expect, it } from 'vitest';
import { secretsFoundIn } from '../contract/safety.js';
import { redactSecrets } from '../session/redact.js';

const found = (text: string, value: string): boolean => secretsFoundIn(text, { pin: value }).length === 1;

describe('a short value is matched only when it stands alone', () => {
  it('is found as a whole field value or a whole token, and taken out', () => {
    for (const text of ['4821', 'PIN: 4821.', 'your code is (4821)', '?pin=4821&x=1', 'code%204821', '{"pin":"4821"}', 'pin_4821']) {
      expect(found(text, '4821'), text).toBe(true);
      expect(redactSecrets(text, { pin: '4821' }), text).toContain('[redacted]');
    }
    expect(redactSecrets('4821 and 4821', { pin: '4821' })).toBe('[redacted] and [redacted]');
    expect(found('say a+b! now', 'a+b!')).toBe(true);
  });

  it('is not found inside a longer number or word', () => {
    for (const text of ['148210', 'order 48213', 'x4821', '4821st', 'é4821']) {
      expect(found(text, '4821'), text).toBe(false);
      expect(redactSecrets(text, { pin: '4821' }), text).toBe(text);
    }
    expect(found('passwords', 'pass')).toBe(false);
    expect(found('1234567x', '1234567')).toBe(false);
  });

  it('a value of 8 characters or more is still found inside longer text', () => {
    expect(found('xx12345678yy', '12345678')).toBe(true);
    expect(redactSecrets('xxcorrect-horseyy', { p: 'correct-horse' })).toBe('xx[redacted]yy');
  });
});
