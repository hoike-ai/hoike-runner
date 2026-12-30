import { describe, expect, it } from 'vitest';
import type { A11ySnapshot } from '../core/driver.js';
import type { SavedCookie } from '../core/browser-state.js';
import { lookOf, marksOf, showsSignedIn, sitesOf, steadyLook, type PageLook } from './own-session.js';

// What tells a signed-in page from a signed-out one, and which sites a person's session is kept for.

const APP = 'https://app.books.test';
const page = (path: string, ...names: string[]): A11ySnapshot => ({ url: `${APP}${path}`, sig: 's', elements: names.map((name, i) => ({ ref: `@e${String(i)}`, role: 'heading', name })) });
const look = (path: string, ...names: string[]): PageLook => lookOf(page(path, ...names));
const twice = (l: PageLook): [PageLook, PageLook] => [l, l];

describe('what a page showed', () => {
  it('keeps no name of an element and no query of an address: both can be a person’s', () => {
    const said = JSON.stringify(look('/plans?token=abc', 'Hello Leilani'));
    expect(said).not.toContain('Leilani');
    expect(said).not.toContain('abc');
  });
});

describe('telling signed in from signed out', () => {
  const signedOut = twice(look('/sign-in', 'Sign in'));

  it('by where the page leads', () => {
    const marks = marksOf(`${APP}/plans`, signedOut, twice(look('/plans', 'Plans')))!;
    expect(marks).toMatchObject({ outAddress: `${APP}/sign-in`, inAddress: `${APP}/plans` });
    expect([showsSignedIn(look('/plans', 'Anything'), marks), showsSignedIn(look('/sign-in', 'Sign in'), marks)]).toEqual([true, false]);
  });

  it('by what the same address shows', () => {
    const marks = marksOf(`${APP}/`, twice(look('/', 'Books', 'Sign in')), twice(look('/', 'Books', 'Your shelf')))!;
    expect(marks.outAddress).toBeUndefined();
    expect([showsSignedIn(look('/', 'Books', 'Your shelf'), marks), showsSignedIn(look('/', 'Books', 'Sign in'), marks)]).toEqual([true, false]);
    // The app was changed since: nothing of the signed-out page is there.
    expect(showsSignedIn(look('/', 'Books', 'Your library'), marks)).toBe(true);
  });

  it('nothing does when both are the same, or when all that differs is what changes by itself', () => {
    expect(marksOf(`${APP}/`, twice(look('/', 'Books')), twice(look('/', 'Books')))).toBeUndefined();
    expect(marksOf(`${APP}/`, [look('/', 'Books', '10:01'), look('/', 'Books', '10:02')], [look('/', 'Books', '10:03'), look('/', 'Books', '10:04')])).toBeUndefined();
  });
});

describe('reading a page until it is steady', () => {
  it('waits for an app that shows itself for a moment before it sends a visitor to the sign-in page', async () => {
    const shown = [page('/plans', 'Plans'), page('/plans', 'Plans'), page('/sign-in', 'Sign in')];
    const read = await steadyLook({ snapshot: async () => (shown.length > 1 ? shown.shift()! : shown[0]!) }, { readMs: 1 });
    expect(read.address).toBe(`${APP}/sign-in`);
  });

  it('gives up on one that never is, with what it shows', async () => {
    let n = 0;
    expect((await steadyLook({ snapshot: async () => page('/', String(n++)) }, { readMs: 1 })).address).toBe(`${APP}/`);
  });
});

describe('the sites the session is kept for', () => {
  const cookie = (domain: string): SavedCookie => ({ name: 'c', value: 'v', domain, path: '/', expires: -1, httpOnly: true, secure: true });
  const sites = (domains: string[], followed: string[] = [], app = APP) => sitesOf({ cookies: domains.map(cookie), origins: [] }, [app], followed);

  it('are the app’s own domain’s that the sign-in went through; every other company’s is somebody else’s, whatever its name', () => {
    expect(sites(['.books.test', 'app.books.test'], [APP, 'https://login.books.test', 'https://books-idp.test', 'https://accounts.google.com', 'https://notbooks.test']))
      .toEqual({ own: ['https://login.books.test'], others: ['https://books-idp.test', 'https://accounts.google.com', 'https://notbooks.test'] });
  });

  it('and those there that hold a cookie though no page of theirs was shown, as some providers do in production', () => {
    expect(sites(['.books.test', 'id.books.test', 'tracker.test'])).toEqual({ own: ['https://id.books.test'], others: [] });
  });

  it('but no neighbor when nothing says that the domain is one owner’s', () => {
    expect(sites(['other.books.test'], ['https://login.books.test'])).toEqual({ own: [], others: ['https://login.books.test'] });
  });

  it('another port of the app’s own computer is the app’s: it gets the same cookies', () => {
    expect(sites([], ['http://localhost:4000', 'http://127.0.0.1:4000'], 'http://localhost:3000')).toEqual({ own: ['http://localhost:4000'], others: ['http://127.0.0.1:4000'] });
  });
});
