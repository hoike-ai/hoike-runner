import { describe, it, expect } from 'vitest';
import { cookieSetArgs, headersArgs } from './auth-apply.js';
import type { BrowserCookie } from '../../core/auth.js';

describe('cookieSetArgs', () => {
  it('emits name+value with url and all attributes', () => {
    const c: BrowserCookie = {
      name: 'fl_member_session',
      value: 'abc.def',
      url: 'https://staging.example.test',
      path: '/',
      httpOnly: true,
      secure: true,
      sameSite: 'Lax',
      expires: 1893456000,
    };
    expect(cookieSetArgs(c)).toEqual([
      'cookies', 'set', 'fl_member_session', 'abc.def',
      '--url', 'https://staging.example.test',
      '--path', '/',
      '--httpOnly',
      '--secure',
      '--sameSite', 'Lax',
      '--expires', '1893456000',
    ]);
  });
  it('omits attributes that are not set (no undefined leakage)', () => {
    expect(cookieSetArgs({ name: 'x', value: 'y' })).toEqual(['cookies', 'set', 'x', 'y']);
  });
  it('includes domain when given', () => {
    expect(cookieSetArgs({ name: 'x', value: 'y', domain: '.example.test' }))
      .toEqual(['cookies', 'set', 'x', 'y', '--domain', '.example.test']);
  });
});

describe('headersArgs', () => {
  it('serializes headers as a JSON arg to `set headers`', () => {
    expect(headersArgs({ Authorization: 'Bearer t' }))
      .toEqual(['set', 'headers', '{"Authorization":"Bearer t"}']);
  });
});
