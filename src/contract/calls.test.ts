import { describe, expect, it } from 'vitest';
import { MAX_CALLS, callsOf, isListedCall, parseCall, readCallList, type CallUse } from './calls.js';
import { patternSchema } from './parts.js';

const USES: CallUse[] = ['read', 'sign_in'];

describe.each(USES)('a list of calls (%s)', (use) => {
  const takes = (line: string, path: string, method = 'POST'): boolean => isListedCall(callsOf(use, [line]), method, path);

  it('a line is a method and the whole path', () => {
    expect(parseCall(use, ' post /api/search ')).toEqual({ ok: true, text: 'POST /api/search', call: { method: 'POST', path: '^/api/search$' } });
    expect([takes('POST /api/search', '/api/search'), takes('POST /api/search', '/api/search', 'PUT'), takes('POST /api/search', '/api/search/clear'), takes('POST /api/search', '/v2/api/search'), takes('POST /a.b', '/aXb'), takes('POST /v1/books:search', '/v1/books:search')])
      .toEqual([true, false, false, false, false, true]);
    expect(patternSchema.safeParse(callsOf(use, ['PUT /a(b)+/:x/$c'])[0]!.path).success).toBe(true);
  });

  it(':name is one segment and never two, nor a batch of operations', () => {
    const one = (s: string): boolean => takes('POST /api/books/:id/search', `/api/books/${s}/search`);
    expect([one('7'), one('a%20b'), one(''), one('7/x'), one('7%2Fx'), one('7%5cx'), one('list,create'), one('list%2Ccreate')]).toEqual([true, true, false, false, false, false, false, false]);
    const last = 'POST /api/auth/signin/:provider';
    expect(['/api/auth/signin/okta', '/api/auth/signin', '/api/auth/signin/', '/api/auth/signin/a/b', '/x/api/auth/signin/okta'].map((p) => takes(last, p))).toEqual([true, false, false, false, false]);
  });

  it.each(['/api/search', 'POST', 'POST api/search', 'POST //evil.test/x', 'POST https://a.test/x', 'GET /api/search', 'DELETE /api/search', 'POST /api/*', 'POST /:any', 'POST /:a/:b', 'POST /api/search?q=1', 'POST /api/../admin',
    'POST /api/{id}', 'POST /a`b', `POST /${'a'.repeat(300)}`])('refuses %s', (line) => {
    expect(parseCall(use, line).ok).toBe(false);
    expect(callsOf(use, [line])).toEqual([]);
  });

  it('a list keeps each call once, says which line is wrong, and has a most', () => {
    expect(readCallList(use, ['post /a', 'POST /a', 'PUT /b'])).toEqual({ ok: true, calls: ['POST /a', 'PUT /b'] });
    expect(readCallList(use, ['POST /a', 'GET /b'])).toMatchObject({ ok: false, message: expect.stringMatching(/^GET \/b: Only a POST/) });
    const many = Array.from({ length: MAX_CALLS[use] + 1 }, (_, i) => `POST /a${String(i)}`);
    expect([readCallList(use, many.slice(1)).ok, readCallList(use, many)]).toEqual([true, { ok: false, message: `List ${String(MAX_CALLS[use])} calls at most.` }]);
  });
});
