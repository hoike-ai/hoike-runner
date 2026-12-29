import { describe, expect, it } from 'vitest';
import { hostSaid, originSaid, plainAddresses, sentElsewhere, withoutQuery } from './refused-address.js';

// What is said when the app sends the browser to an address its environment doesn't have.

const SIGN_IN = 'http://auth.localhost:8090/realms/a/protocol/openid-connect/auth?client_id=web&state=abc123&code_challenge=xyz';
const SAID = 'It was sent to auth.localhost:8090, which isn’t part of this environment. Add it under Sign-in and other addresses to let Hoʻike follow it.';

describe('the reason', () => {
  it('names the host and the way out, and nothing else of the address', () => {
    expect(sentElsewhere(SIGN_IN)).toBe(SAID);
    expect(sentElsewhere('https://kai:pw@login.example.com/a?b=c#d')).toMatch(/^It was sent to login\.example\.com, which/);
  });

  it('says the scheme only where the host alone would be read as the other one', () => {
    expect(sentElsewhere('http://login.example.com/a?b=c')).toMatch(/^It was sent to http:\/\/login\.example\.com, which/);
    expect(sentElsewhere('https://auth.localhost:8443/a')).toMatch(/^It was sent to https:\/\/auth\.localhost:8443, which/);
  });

  it('can be read back to the address to add', () => {
    for (const origin of ['http://auth.localhost:8090', 'https://auth.localhost:8443', 'https://login.example.com', 'http://login.example.com', 'http://127.0.0.1:9000', 'http://192.168.1.4', 'http://[::1]:8090']) {
      expect(originSaid(sentElsewhere(`${origin}/x?y=z`)), origin).toBe(origin);
    }
    expect(originSaid('The first page did not open.')).toBeUndefined();
    expect(hostSaid(SAID)).toBe('auth.localhost:8090');
  });

  it('an address with no host is not repeated', () => {
    for (const url of ['', 'javascript:alert(1)', 'data:text/html,secret', 'http://']) {
      const said = sentElsewhere(url);
      expect(said).toBe('It was sent to an address that isn’t part of this environment.');
      expect(originSaid(said)).toBeUndefined();
    }
  });
});

describe('a reason that was stored before, or that has a whole address in it', () => {
  it('is said the new way', () => {
    for (const verb of ['opening', 'navigating to']) expect(plainAddresses(`${verb} "${SIGN_IN}" is outside this environment, so it was not performed`)).toBe(SAID);
    // The address was so long that the end of the sentence was cut off.
    expect(plainAddresses(`opening "${SIGN_IN}&nonce=aaaa…`)).toBe(SAID);
    expect(plainAddresses(SAID)).toBe(SAID);
  });

  it('shows no address with its query, in any other sentence', () => {
    expect(plainAddresses(`sign-in failed: the browser is still on ${SIGN_IN}.`)).toBe('sign-in failed: the browser is still on http://auth.localhost:8090/realms/a/protocol/openid-connect/auth.');
    expect(plainAddresses('opening "https://a.test/x?token=1" was refused: a protected page')).toBe('opening "https://a.test/x" was refused: a protected page');
    expect(plainAddresses('(https://u:p@a.test/x#id_token=1), then https://b.test?c=d')).toBe('(https://a.test/x), then https://b.test');
    expect(plainAddresses('wss://a.test/live?ticket=abc123, ws://u:p@b.test/x#k and 9https://c.test/?t=1')).toBe('wss://a.test/live, ws://b.test/x and 9https://c.test/');
    expect(plainAddresses('Did it open? Yes.')).toBe('Did it open? Yes.');
  });
});

it('an address without its query, its fragment and its password', () => {
  expect(withoutQuery(SIGN_IN)).toBe('http://auth.localhost:8090/realms/a/protocol/openid-connect/auth');
  expect(withoutQuery('https://u:p@a.test/x#y')).toBe('https://a.test/x');
  expect(withoutQuery('/x?y=1')).toBe('/x');
  expect(withoutQuery('//a.test/x?y=1')).toBe('//a.test/x');
});
