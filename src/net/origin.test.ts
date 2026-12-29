import { describe, it, expect } from 'vitest';
import { originsOf, isAllowedUrl, rawAddressPositions, resolveRawAddress } from './origin.js';

const STAGING = originsOf({ groups: 'https://staging.example.test', api: 'https://api.staging.example.test/v1' });

describe('origin allowlist', () => {
  it('derives origins from the environment base urls and ignores junk', () => {
    expect(STAGING).toEqual(['https://staging.example.test', 'https://api.staging.example.test']);
    expect(originsOf({ a: 'not a url', b: '' })).toEqual([]);
  });

  it('allows the same origin, rejects production, internal and odd-scheme urls', () => {
    expect(isAllowedUrl('https://staging.example.test/pricing?x=1', STAGING)).toBe(true);
    expect(isAllowedUrl('https://example.test/', STAGING)).toBe(false);
    expect(isAllowedUrl('http://169.254.169.254/latest/meta-data/', STAGING)).toBe(false);
    expect(isAllowedUrl('http://server:8080/health', STAGING)).toBe(false);
    expect(isAllowedUrl('file:///etc/passwd', STAGING)).toBe(false);
    expect(isAllowedUrl('javascript:alert(1)', STAGING)).toBe(false);
    expect(isAllowedUrl('http://staging.example.test/', STAGING)).toBe(false); // scheme matters
    expect(isAllowedUrl('https://staging.example.test@evil.example/', STAGING)).toBe(false); // userinfo trick
    expect(isAllowedUrl('https://staging.example.test.evil.example/', STAGING)).toBe(false);
  });

  it('rejects everything when there are no allowed origins', () => {
    expect(isAllowedUrl('https://staging.example.test/', [])).toBe(false);
  });
});

describe('raw command addresses', () => {
  it('names the argument positions an address verb loads', () => {
    expect(rawAddressPositions(['open', 'staging.example.test'])).toEqual([1]);
    expect(rawAddressPositions(['goto', '/groups', '--headers', '{}'])).toEqual([1]);
    expect(rawAddressPositions(['open', '/groups', '--made-up', 'value'])).toEqual([1, 3]); // the value of a flag that is not known is checked as an address, which fails closed
    expect(rawAddressPositions(['tab', 'new', '--label', 'docs', 'example.test'])).toEqual([4]);
    expect(rawAddressPositions(['tab', 'new'])).toEqual([]);
    expect(rawAddressPositions(['tab', 'list'])).toEqual([]);
    expect(rawAddressPositions(['tab', 't2'])).toEqual([]);
    expect(rawAddressPositions(['tab', 'close', 'docs'])).toEqual([]);
    expect(rawAddressPositions(['window', 'new', 'example.test'])).toEqual([2]);
    expect(rawAddressPositions(['diff', 'url', 'a.test', 'b.test', '--screenshot', '--selector', '#main'])).toEqual([2, 3]);
    expect(rawAddressPositions(['diff', 'snapshot', '--selector', '#main'])).toEqual([]);
    expect(rawAddressPositions(['vitals', 'example.test', '--json'])).toEqual([1]);
    expect(rawAddressPositions(['vitals'])).toEqual([]);
    expect(rawAddressPositions(['web-vitals', 'example.test'])).toEqual([1]);
    expect(rawAddressPositions(['a11y', '--tags', 'wcag2a', '-s', 'main', 'example.test'])).toEqual([5]);
    expect(rawAddressPositions(['a11y'])).toEqual([]);
    expect(rawAddressPositions(['pushstate', '/next'])).toEqual([1]);
    expect(rawAddressPositions(['click', '@e1'])).toEqual([]);
    expect(rawAddressPositions(['fill', '@e1', 'example.test'])).toEqual([]); // typed text is not an address
  });

  it('resolves an argument the way agent-browser loads it: a path against the base, a bare host with https://', () => {
    const base = 'https://staging.example.test';
    expect(resolveRawAddress('/groups?x=1', base)).toBe('https://staging.example.test/groups?x=1');
    expect(resolveRawAddress('https://staging.example.test/a', base)).toBe('https://staging.example.test/a');
    expect(resolveRawAddress('example.test', base)).toBe('https://example.test');
    expect(resolveRawAddress('staging.example.test/groups', base)).toBe('https://staging.example.test/groups');
    expect(resolveRawAddress('localhost:3000/x', base)).toBe('https://localhost:3000/x');
    expect(resolveRawAddress('//evil.example/x', base)).toBe('https://evil.example/x');
    for (const odd of ['javascript:alert(1)', 'data:text/html,hi', 'file:///etc/passwd', 'about:blank', 'view-source:https://x.test', 'http://x.test']) expect(resolveRawAddress(odd, base)).toBe(odd);
    // No base: a path cannot be made absolute, so it stays a path and is refused by isAllowedUrl.
    expect(isAllowedUrl(resolveRawAddress('/groups', undefined), STAGING)).toBe(false);
  });
});
