import { describe, it, expect } from 'vitest';
import { checkRaw } from './raw.js';

// Every address a raw command can load stays on the environment, whether it has a scheme or not.
const env = { allowedOrigins: ['https://staging.example.test'], baseUrl: 'https://staging.example.test' };

describe('checkRaw addresses', () => {
  it('refuses a bare host or protocol-relative address that is off the environment, for every verb that loads one', () => {
    for (const argv of [
      ['open', 'example.com'], ['goto', 'example.com/groups'], ['navigate', '//evil.example/x'], ['pushstate', 'example.com'],
      ['diff', 'url', 'example.com', 'staging.example.test'], ['diff', 'url', 'https://staging.example.test', 'example.com'],
      ['tab', 'new', 'example.com'], ['tab', 'new', '--label', 'docs', 'example.com'], ['window', 'new', 'example.com'],
      ['vitals', 'example.com'], ['vitals', 'http://staging.example.test/'], ['open', 'localhost:3000'], ['tab', 'new', 'about:blank'],
    ]) {
      expect(checkRaw(argv, env), argv.join(' ')).toMatchObject({ ok: false, code: 'unsupported_action', message: expect.stringContaining('outside this environment') });
    }
  });

  it('allows an address on the environment, and rewrites it to a full address so the browser never has to guess', () => {
    expect(checkRaw(['open', 'staging.example.test/groups'], env)).toEqual({ ok: true, argv: ['open', 'https://staging.example.test/groups'], readOnly: false });
    expect(checkRaw(['tab', 'new', '--label', 'docs', '/groups'], env)).toEqual({ ok: true, argv: ['tab', 'new', '--label', 'docs', 'https://staging.example.test/groups'], readOnly: false });
    expect(checkRaw(['diff', 'url', '/a', 'https://staging.example.test/b'], env)).toMatchObject({ ok: true, argv: ['diff', 'url', 'https://staging.example.test/a', 'https://staging.example.test/b'] });
    expect(checkRaw(['vitals', '/groups', '--json'], env)).toMatchObject({ ok: true, argv: ['vitals', 'https://staging.example.test/groups', '--json'], readOnly: false });
    expect(checkRaw(['vitals'], env)).toMatchObject({ ok: true });
    expect(checkRaw(['tab', 'new'], env)).toMatchObject({ ok: true });
  });

  it('does not treat tab handles, typed text or selectors as addresses', () => {
    for (const argv of [['tab'], ['tab', 'list'], ['tab', 't2'], ['tab', 'docs'], ['tab', 'close', 'docs'], ['fill', '@e1', 'plain words'], ['diff', 'snapshot'], ['click', '@e2'], ['find', 'text', 'example.com', 'click']]) {
      expect(checkRaw(argv, env), argv.join(' ')).toMatchObject({ ok: true });
    }
  });

  it('keeps tab list a read and vitals an action (it loads a page)', () => {
    expect(checkRaw(['tab', 'list'], env)).toMatchObject({ ok: true, readOnly: true });
    expect(checkRaw(['tab'], env)).toMatchObject({ ok: true, readOnly: true });
    expect(checkRaw(['vitals'], env)).toMatchObject({ ok: true, readOnly: false });
  });
});

describe('what a raw command changes', () => {
  it('a storage set or clear is an action, so it is recorded and replays; a storage read is not', () => {
    for (const argv of [['storage', 'local', 'set', 'theme', 'dark'], ['storage', 'session', 'set', 'k', 'v'], ['storage', 'local', 'clear'], ['storage', 'session', 'clear']]) {
      expect(checkRaw(argv, env), argv.join(' ')).toMatchObject({ ok: true, readOnly: false });
    }
    for (const argv of [['storage', 'local'], ['storage', 'session'], ['storage', 'local', 'theme'], ['network', 'request', 'r1'], ['network', 'requests']]) {
      expect(checkRaw(argv, env), argv.join(' ')).toMatchObject({ ok: true, readOnly: true });
    }
  });
});
