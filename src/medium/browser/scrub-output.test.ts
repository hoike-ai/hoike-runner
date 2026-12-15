import { describe, it, expect } from 'vitest';
import { scrubKeyed, scrubMessage, scrubValue } from './scrub-output.js';

describe('scrub-output (auth secrets never leave the driver)', () => {
  it('replaces values under secret-looking keys, whole-value tokens and credentials in text', () => {
    const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1c2VyXzEifQ.c2lnbmF0dXJl';
    const out = scrubValue({
      cookie: 'sid=abc', Authorization: 'Bearer abc.def', authToken: 'x', password: 'hunter2', session: 'sess_123', sid: 'z', __clerk_db_jwt: 'a',
      note: `use Bearer abcdef0123456789 and ${jwt}`, inside: 'kept', outside: 'kept too', title: 'Plan', count: 3, ok: true, nothing: null, list: [{ apiKey: 'k1' }, 'plain'],
    }).value as Record<string, unknown>;
    expect(out).toMatchObject({
      cookie: '[redacted]', Authorization: '[redacted]', authToken: '[redacted]', password: '[redacted]', session: '[redacted]', sid: '[redacted]', __clerk_db_jwt: '[redacted]',
      inside: 'kept', outside: 'kept too', title: 'Plan', count: 3, ok: true, nothing: null,
    });
    expect(String(out['note'])).not.toMatch(/abcdef0123456789|eyJ/);
    expect(out['list']).toEqual([{ apiKey: '[redacted]' }, 'plain']);
    expect(JSON.stringify(out)).not.toContain('hunter2');
  });

  it('caps size and depth, and says it did', () => {
    const big = scrubValue('some words and more words '.repeat(2_000), 1_000);
    expect(big.truncated).toBe(true);
    expect(String(big.value).length).toBeLessThanOrEqual(1_000);
    expect(scrubValue({ a: 1 }).truncated).toBe(false);
    const many = scrubValue(Array.from({ length: 500 }, (_, i) => i)).value as unknown[];
    expect(many).toHaveLength(201);
    expect(many.at(-1)).toBe('[300 more]');
    let deep: unknown = 'leaf';
    for (let i = 0; i < 20; i++) deep = { a: deep };
    expect(JSON.stringify(scrubValue(deep).value)).toContain('[too deep]');
  });

  it('scrubKeyed and scrubMessage', () => {
    expect(scrubKeyed('user_token', 'hello')).toBe('[redacted]');
    expect(scrubKeyed('theme', 'dark')).toBe('dark');
    expect(scrubKeyed('theme', 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1c2VyXzEifQ.c2lnbmF0dXJl')).toBe('[redacted]');
    expect(scrubMessage('failed at https://x.test/cb?token=abcdefghijklmnopqrstuvwxyz0123456789 Bearer abc123')).not.toMatch(/abcdefghijklmnop|abc123/);
  });
});

describe('a script or raw result keeps no JWT or Bearer token that sits in a path in text', () => {
  const JWT = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2lnbmF0dXJlYWJjZGVm';
  it('scrubValue and scrubKeyed redact by shape whatever stands next to the token', () => {
    for (const text of [`{path:/api/s/${JWT}}`, `{\"url\":\"/api/session/${JWT}\"}`, `GET /api/x\`${JWT}\``, `next=/api/s/${JWT}|other`, `Authorization: Bearer /abc123DEF456ghi789JKL012mno345`]) {
      const out = JSON.stringify(scrubValue({ text, list: [text] }).value);
      expect(out, text).not.toContain(JWT);
      expect(out, text).not.toContain('abc123DEF456ghi789');
      expect(scrubKeyed('note', text), text).not.toContain(JWT);
    }
  });
});

