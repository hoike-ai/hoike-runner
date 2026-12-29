import { describe, expect, it } from 'vitest';
import type { RequestGuardSpec } from '../../core/driver.js';
import { judgeRequest, overridesOf, socketMayOpen, startNetworkGuard, type SentRequest } from './network-guard.js';

const APP = 'https://app.test';
const spec = (over: Partial<RequestGuardSpec> = {}): RequestGuardSpec => ({
  origins: [APP], denyHosts: [], blockUnsafe: true, blockEveryPath: true, allowUnsafePaths: [], letReads: true, readCalls: [{ method: 'POST', path: '^/search$' }], ...over,
} as RequestGuardSpec);
const req = (method: string, path: string, over: Partial<SentRequest> = {}): SentRequest => ({ method, url: `${APP}${path}`, headers: {}, ...over });
const FORM = { 'Content-Type': 'application/x-www-form-urlencoded' };

describe('the methods a request names', () => {
  it.each(['X-HTTP-Method-Override', 'x-http-method', 'X-Method-Override'])('reads the header %s', (h) => {
    expect(overridesOf(req('GET', '/a', { headers: { [h]: 'delete' } }))).toEqual([{ method: 'DELETE', by: `the header ${h}` }]);
  });
  it('reads _method in the address, a form, a multipart form and a JSON body', () => {
    const multipart = '--b\r\nContent-Disposition: form-data; name="_method"\r\n\r\nPUT\r\n--b--';
    expect(overridesOf(req('GET', '/a?_method=PUT'))[0]?.method).toBe('PUT');
    expect(overridesOf(req('POST', '/a', { headers: FORM, body: 'x=1&_method=patch' }))[0]?.method).toBe('PATCH');
    expect(overridesOf(req('POST', '/a', { headers: { 'content-type': 'multipart/form-data; boundary=b' }, body: multipart }))[0]?.method).toBe('PUT');
    expect(overridesOf(req('POST', '/a', { body: '{"_method":"DELETE"}' }))[0]?.method).toBe('DELETE');
  });
});

describe('what a read-only browser may send', () => {
  const went = (r: SentRequest, s = spec()): boolean => judgeRequest(s, r).go;
  it('lets reads, listed calls and calls to other sites go, and refuses the rest', () => {
    expect(went(req('GET', '/a'))).toBe(true);
    expect(went(req('POST', '/search'))).toBe(true);
    expect(went({ ...req('POST', '/'), url: 'https://other.test/x' })).toBe(true);
    expect(went(req('POST', '/orders'))).toBe(false);
    expect(went(req('POST', '/orders'), spec({ blockUnsafe: false }))).toBe(true);
  });
  it('refuses a listed call, or a read, that asks to be taken as a write, and names that method', () => {
    for (const r of [req('POST', '/search', { headers: { 'X-HTTP-Method-Override': 'DELETE' } }), req('GET', '/a', { headers: { 'X-HTTP-Method-Override': 'DELETE' } })]) {
      expect(judgeRequest(spec(), r)).toMatchObject({ go: false, blocked: { method: 'DELETE', why: expect.stringMatching(/read-only.*asks to be taken as DELETE/) } });
    }
  });
  it('a write that calls itself a read is still a write', () => {
    expect(went(req('POST', '/orders', { headers: { 'X-HTTP-Method-Override': 'GET' } }))).toBe(false);
    expect(went(req('POST', '/search', { headers: { 'X-HTTP-Method-Override': 'GET' } }))).toBe(true);
  });
  it('refuses a form to a listed call when the form could not be read', () => {
    expect(went(req('POST', '/search', { headers: FORM, body: null }))).toBe(false);
    expect(went(req('POST', '/search', { headers: { 'content-type': 'application/json' }, body: null }))).toBe(true);
  });
});

it('connects only to a browser on this computer', async () => {
  await expect(startNetworkGuard({ cdpUrl: 'ws://203.0.113.5:9222/devtools/browser/x', initScript: '', onLost: () => undefined })).rejects.toThrow(/this computer/);
});

it('knows a socket the page’s guard should have refused', () => {
  const s = { origins: ['https://app.test'], blockUnsafe: true, allowUnsafePaths: ['^/api/ping'], deniedProcedures: [], deniedPaths: [], readCalls: [{ method: 'POST', path: '^/api/live$' }] };
  expect(['wss://app.test/api/x', 'wss://app.test/api/live', 'wss://app.test/api/ping', 'wss://app.test/other', 'wss://else.test/api/x'].map((u) => socketMayOpen(s, u))).toEqual([false, true, true, true, true]);
  expect(socketMayOpen({ ...s, blockEveryPath: true }, 'wss://app.test/other')).toBe(false);
  expect(socketMayOpen({ ...s, blockUnsafe: false }, 'wss://app.test/api/x')).toBe(true);
});
