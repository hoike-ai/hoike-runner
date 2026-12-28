import { describe, expect, it } from 'vitest';
import { scrubAddress, withoutMarks, withSecretPathSegments } from '../replay/scrub.js';
import { checkMap, entriesAt, patternText, place, wordsOf, type MapEntry } from './index.js';
import { languageOf, relationOf, walk, type Texts } from './segment.js';

const SITE = 'https://books.test';
/** An entry from its pattern as a person reads it: `/groups/:id?tab=a#/x`. Its screen is called what `screen` says, or the pattern itself. */
const entry = (pattern: string, screen = pattern): MapEntry => {
  const [before, hash] = pattern.split('#') as [string, string | undefined];
  const [path, query] = before.split('?') as [string, string | undefined];
  const pairs = query?.split('&').map((p) => p.split('=') as [string, string | undefined]).map(([k, v]) => [k, v ?? null] as const);
  return { screenId: screen, app: 'web', path, ...(hash !== undefined ? { hash } : {}), ...(pairs !== undefined ? { query: Object.fromEntries(pairs) } : {}) };
};
const entries = (...patterns: string[]): MapEntry[] => patterns.map((p) => entry(p));
/** The screen an address is placed on, or why it is on none. */
const at = (patterns: string[], address: string): string => {
  const p = place(entries(...patterns), address === '' || address.startsWith('/') ? `${SITE}${address}` : address);
  return p.placed ? p.screenId : `(${p.why})`;
};

describe('placing an address', () => {
  it.each([
    // A literal, a parameter, and the more specific of two whichever comes first.
    [['/'], '/', '/'],
    [['/'], '', '/'],
    [['/posts/:id', '/posts/new'], '/posts/new', '/posts/new'],
    [['/posts/new', '/posts/:id'], '/posts/new', '/posts/new'],
    [['/posts/:id', '/posts/new'], '/posts/7', '/posts/:id'],
    [['/posts/:id'], '/posts', '(no_match)'],
    [['/posts/:id'], '/posts/7/edit', '(no_match)'],
    [['/posts'], '/Posts', '(no_match)'],
    [[], '/posts', '(no_match)'],
    // Affixes, words and digits.
    [['/foo-:c', '/:page'], '/foo-1', '/foo-:c'],
    [['/foo-:c', '/:page'], '/foo-', '/:page'],
    [['/:file.json'], '/a.json', '/:file.json'],
    [['/(list|board)', '/:view'], '/board', '/(list|board)'],
    [['/(list|board)', '/:view'], '/boards', '/:view'],
    [['/orders/(\\d+)', '/orders/:slug'], '/orders/12', '/orders/(\\d+)'],
    [['/orders/:id(\\d+)', '/orders/:slug'], '/orders/12a', '/orders/:slug'],
    [['/v1.0/x'], '/v1a0/x', '(no_match)'],
    // The rest of a path: at least one more segment.
    [['/docs/*', '/docs/:page', '/docs/intro'], '/docs/intro', '/docs/intro'],
    [['/docs/*', '/docs/:page', '/docs/intro'], '/docs/setup', '/docs/:page'],
    [['/docs/*', '/docs/:page', '/docs/intro'], '/docs/a/b/c', '/docs/*'],
    [['/docs/*'], '/docs', '(no_match)'],
    [['/docs/*'], '/docs/', '(no_match)'],
    [['/*'], '/', '(no_match)'],
    // An optional segment is two entries.
    [['/docs', '/docs/:page'], '/docs', '/docs'],
    [['/docs', '/docs/:page'], '/docs/a', '/docs/:page'],
    // One last slash says nothing.
    [['/groups/:id'], '/groups/7/', '/groups/:id'],
    // Letters outside ASCII, as written and as a browser says them.
    [['/über/:id'], '/%C3%BCber/1', '/über/:id'],
    [['/über/:id'], '/%c3%bcber/1', '/über/:id'],
    // A letter, a digit, -, ., _ or ~ is the same page written either way. Any other character is not: %2F is no slash.
    [['/~me'], '/%7Eme', '/~me'],
    [['/%7eme'], '/~me', '/%7eme'],
    [['/#/~me'], '/#/%7Eme', '/#/~me'],
    [['/a/b', '/:x'], '/a%2Fb', '/:x'],
  ])('%j: %s is on %s', (patterns, address, screen) => {
    expect(at(patterns, address)).toBe(screen);
  });

  it.each([
    // A set of required keys and values: the order and any other key say nothing.
    [['/s?tab=a'], '/s?tab=a&page=2', '/s?tab=a'],
    [['/s?tab=a&view=b'], '/s?view=b&x=1&tab=a', '/s?tab=a&view=b'],
    [['/s?tab=a'], '/s?tab=b', '(no_match)'],
    [['/s?tab=a'], '/s', '(no_match)'],
    [['/s', '/s?tab=a'], '/s?tab=a', '/s?tab=a'],
    [['/s', '/s?tab=a'], '/s?tab=b', '/s'],
    // A key with any value, an empty one too.
    [['/s', '/s?invoice'], '/s?invoice=7', '/s?invoice'],
    [['/s', '/s?invoice'], '/s?invoice', '/s?invoice'],
    [['/s?invoice', '/s?invoice=new'], '/s?invoice=new', '/s?invoice=new'],
    // The first of a repeated key counts.
    [['/s?tab=a', '/s?tab=b'], '/s?tab=b&tab=a', '/s?tab=b'],
    [['/s?q=a b'], '/s?q=a+b', '/s?q=a b'],
  ])('query: %j: %s is on %s', (patterns, address, screen) => {
    expect(at(patterns, address)).toBe(screen);
  });

  it.each([
    [['/', '/#/groups/:id'], '/#/groups/7', '/#/groups/:id'],
    [['/', '/#/'], '/#/', '/#/'],
    [['/app#/groups/new', '/app#/groups/:id'], '/app#/groups/new', '/app#/groups/new'],
    [['/#/groups'], '/#!/groups', '/#/groups'],
    // A route after # that no entry names is not the page before it.
    [['/', '/#/groups/:id'], '/#/settings', '(no_match)'],
    [['/#/groups'], '/', '(no_match)'],
    // An anchor is no route.
    [['/help'], '/help#contact', '/help'],
    // The query may stand on either side of the #.
    [['/#/groups', '/?tab=a#/groups'], '/#/groups?tab=a', '/?tab=a#/groups'],
    [['/#/groups', '/?tab=a#/groups'], '/?tab=a#/groups', '/?tab=a#/groups'],
  ])('a # route: %j: %s is on %s', (patterns, address, screen) => {
    expect(at(patterns, address)).toBe(screen);
  });

  it.each([
    // What was scrubbed may have been anything a parameter takes, and is never a literal.
    [['/invite/:token'], '/invite/…', '/invite/:token'],
    [['/invite/:token'], '/invite/%E2%80%A6', '/invite/:token'],
    [['/invite/(\\d+)'], '/invite/…', '/invite/(\\d+)'],
    // A fixed text that scrubbing leaves alone can't be what was hidden, unless the place alone hid it (`*`). One that looks secret may be.
    [['/x/(a|b)', '/x/:id'], '/x/…', '/x/:id'],
    [['/x/(a|b)'], '/x/…*', '/x/(a|b)'],
    [['/invite/new', '/invite/:token'], '/invite/…*', '(tie)'],
    [['/r/quarterly-financial-report-overview', '/r/:x'], '/r/…', '(tie)'],
    [['/r/quarterly-financial-report-overview', '/r/:x'], '/r/a-…', '/r/:x'],
    // Nothing else fits, and still nobody knows that it was this page.
    [['/r/quarterly-financial-report-overview'], '/r/…', '(tie)'],
    [['/list?state=open'], '/list?state=…', '(tie)'],
    [['/#/r/quarterly-financial-report-overview', '/#/r/:x'], '/#/r/…', '(tie)'],
    [['/x/doc-:c'], '/x/…', '/x/doc-:c'],
    [['/x/doc-:c(\\d+)'], '/x/doc-…', '/x/doc-:c(\\d+)'],
    [['/invite/new'], '/invite/…', '(no_match)'],
    [['/invite/new', '/invite/:token'], '/invite/…', '/invite/:token'],
    [['/invite/*'], '/invite/…/x', '/invite/*'],
    // Nobody can tell which of these it was.
    [['/o/(\\d+)', '/o/:slug'], '/o/…', '(tie)'],
    [['/o/doc-:c', '/o/:slug'], '/o/…', '(tie)'],
    [['/o/(\\d+)', '/o/:slug'], '/o/a-…', '/o/:slug'],
    // One of them is more specific for a reason that has nothing to do with it.
    [['/o/:slug/edit', '/o/*'], '/o/…/edit', '/o/:slug/edit'],
    [['/#/o/(\\d+)', '/#/o/:slug'], '/#/o/…', '(tie)'],
    // Several things scrubbed out of one segment.
    [['/x/a-:c', '/x/(b|c)'], '/x/a-…-…', '/x/a-:c'],
    [['/x/b-:c'], '/x/a-…-…', '(no_match)'],
    // A value that was scrubbed may have been the one an entry asks for.
    [['/list', '/list?state=open'], '/list?state=…', '(tie)'],
    [['/list', '/list?state=open'], '/list?state=%E2%80%A6', '(tie)'],
    [['/list?state=open', '/list?state=closed'], '/list?state=…', '(tie)'],
    [['/list', '/list?state'], '/list?state=…', '/list?state'],
    [['/list', '/list?state=open'], '/list?token=…', '/list'],
  ])('scrubbed: %j: %s is on %s', (patterns, address, screen) => {
    expect(at(patterns, address)).toBe(screen);
  });

  it('a tie names its screens, and two entries of one screen are no tie', () => {
    const [digits, slug] = [entry('/o/(\\d+)', 'scr_a'), entry('/o/:slug', 'scr_b')];
    expect(place([digits, slug], `${SITE}/o/…`)).toEqual({ placed: false, why: 'tie', screenIds: ['scr_a', 'scr_b'] });
    expect(place([digits, { ...slug, screenId: 'scr_a' }], `${SITE}/o/…`)).toMatchObject({ placed: true, screenId: 'scr_a' });
  });

  it('what is no web address is on no screen', () => {
    for (const address of ['about:blank', 'data:text/html,x', 'nonsense', '']) expect(place(entries('/*', '/'), address)).toEqual({ placed: false, why: 'no_match' });
  });

  it('only the entries of the apps at an address count for it', () => {
    const all: MapEntry[] = [{ ...entry('/', 'home') }, { ...entry('/', 'admin'), app: 'admin' }];
    const urls = { web: `${SITE}/shop`, admin: 'https://admin.books.test' };
    expect(entriesAt(all, urls, 'https://admin.books.test/').map((e) => e.screenId)).toEqual(['admin']);
    expect(entriesAt(all, urls, `${SITE}/x`).map((e) => e.screenId)).toEqual(['home']);
    expect(entriesAt(all, urls, 'https://login.example-idp.test/')).toEqual([]);
  });
});

describe('checking a map', () => {
  const refused = (...patterns: string[]): string[] => {
    const r = checkMap(entries(...patterns));
    return r.ok ? [] : r.refusals.map((x) => x.reason);
  };

  it.each([
    ['groups', /starts with \//],
    ['/groups/', /last slash/],
    ['/a//b', /empty/],
    ['/a/../b', /\.\./],
    ['/a/:id?', /two entries/],
    ['/a/:id+', /two entries|separate entries/],
    ['/a/:id*', /separate entries/],
    ['/a/{b}?', /braces|\{/],
    ['/a/*/z', /only at the end/],
    ['/a/b*', /only at the end/],
    ['/a/:from-:to', /one parameter/],
    ['/a/:', /name/],
    ['/a/:id/b/:id', /:id twice/],
    ['/a/([a-z]+)', /\(a\|b\) or \(\\d\+\)/],
    ['/a/(x', /\(a\|b\) or \(\\d\+\)/],
    ['/a/(x|y.z)', /\(a\|b\) or \(\\d\+\)/],
    ['/a/b\\c', /\\/],
    ['/a b', /space/],
    // URLPattern would read a parameter called `id$x`, which takes everything.
    ['/a/:id$x', /only letters, digits and _/],
    ['/a/:id$', /only letters, digits and _/],
    ['/a/:idé', /only letters, digits and _/],
    // No address is ever written so.
    ['/a/x\\y(\\d+)', /\\/],
    ['/a/%2e/b', /no address/],
    ['/a/%2E%2e', /no address/],
    ['/a/…', /no address/],
  ])('refuses %s, and says why', (path, why) => {
    const r = checkMap([{ screenId: 's', app: 'web', path }]);
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.refusals).toHaveLength(1);
    expect(r.refusals[0]).toMatchObject({ entries: [0], patterns: [path] });
    expect(r.refusals[0]!.reason).toMatch(why);
    expect(r.refusals[0]!.reason).toContain(path);
  });

  it('refuses the same syntax after the #, and an empty query key', () => {
    expect(refused('/#/a/:id/')).toEqual([expect.stringMatching(/last slash/)]);
    expect(checkMap([{ screenId: 's', app: 'web', path: '/', hash: 'top' }])).toMatchObject({ ok: false });
    expect(checkMap([{ screenId: 's', app: 'web', path: '/', query: { '': 'x' } }])).toMatchObject({ ok: false });
  });

  it('refuses text that the database can\'t keep, and a value that no visit keeps', () => {
    for (const bad of ['\0', '\ud800']) {
      for (const over of [{ path: `/a${bad}` }, { hash: `/a${bad}` }, { query: { q: `a${bad}` } }, { query: { [`q${bad}`]: null } }, { app: `web${bad}` }]) {
        const r = checkMap([{ screenId: 's', app: 'web', path: '/', ...over }]);
        expect(!r.ok && r.refusals.map((x) => x.reason), JSON.stringify(over)).toEqual([expect.stringMatching(/character that is no text/)]);
      }
    }
    expect(checkMap([{ screenId: 's', app: 'web', path: '/', query: { q: 'a😀' } }]).ok).toBe(true);
    expect(checkMap([{ screenId: 's', app: 'web', path: '/', query: { q: 'a…' } }]).ok).toBe(true);
    expect(checkMap([{ screenId: 's', app: 'web', path: '/', query: { q: '…' } }])).toMatchObject({ ok: false, refusals: [{ reason: expect.stringMatching(/no address/) }] });
  });

  it('two apps at one address are checked against each other when the caller says so', () => {
    const map: MapEntry[] = [entry('/:page', 'a'), { ...entry('/:x', 'b'), app: 'admin' }, { ...entry('/about', 'c'), app: 'admin' }];
    expect(checkMap(map, ['web', 'admin']).ok).toBe(true);
    expect(checkMap(map, ['web', 'admin'], () => true)).toMatchObject({ ok: false, refusals: [{ entries: [0, 1], patterns: ['/:page', '/:x'], reason: expect.stringMatching(/web.*admin.*one address/) }] });
    expect(checkMap(map.slice(1), ['web', 'admin'], () => true).ok).toBe(true);
    // An environment may put them at one address later. Then nobody can tell, and nothing is guessed.
    expect(place(map, `${SITE}/x`)).toMatchObject({ placed: false, why: 'tie' });
  });

  it('takes two patterns of which one is more specific, and puts it first', () => {
    const r = checkMap(entries('/*', '/posts/:id', '/posts/new', '/posts/(\\d+)', '/posts', '/posts/new?draft=1', '/posts/new?draft'));
    expect(r.ok && r.entries.map(patternText)).toEqual(['/posts/new?draft=1', '/posts/new?draft', '/posts/new', '/posts/(\\d+)', '/posts/:id', '/posts', '/*']);
  });

  it.each([
    ['/a/:id', '/a/:slug'],
    ['/a/(x|y)', '/a/(y|x)'],
    ['/a/:n(\\d+)', '/a/(\\d+)'],
    ['/a?x=1&y=2', '/a?y=2&x=1'],
    ['/über', '/%C3%BCber'],
  ])('refuses a tie: %s and %s, naming both', (a, b) => {
    const r = checkMap(entries(a, b));
    expect(r).toMatchObject({ ok: false, refusals: [{ entries: [0, 1], patterns: [patternText(entry(a)), patternText(entry(b))] }] });
    if (!r.ok) expect(r.refusals[0]!.reason).toMatch(/same addresses/);
  });

  it.each([
    ['/:a/new', '/posts/:id', '/posts/new'],
    ['/:a/b/*', '/x/*', '/x/b/z'],
    ['/foo-:c', '/:c-bar', '/foo-1-bar'],
    ['/(a|b)', '/(b|c)', '/b'],
    ['/a1:x', '/a:n(\\d+)', '/a12'],
    ['/s?tab=a', '/s?modal=b', '/s?tab=a&modal=b'],
    ['/s?tab=a', '/:page', undefined],
    ['/:page?tab=a', '/s', '/s?tab=a'],
    ['/:a#/x', '/p#/:b', '/p#/x'],
  ])('%s and %s: refused when an address (%s) fits both and neither is more specific', (a, b, both) => {
    const r = checkMap(entries(a, b));
    if (both === undefined) return expect(r.ok).toBe(true);
    expect(r).toMatchObject({ ok: false, refusals: [{ patterns: [a, b] }] });
    if (!r.ok) expect(r.refusals[0]!.reason).toMatch(/neither is more specific/);
    // The address is real: each of the two alone would take it.
    expect([at([a], both), at([b], both)]).toEqual([a, b]);
  });

  it.each([
    ['/a', '/b'], ['/a/:id', '/a'], ['/foo-:c', '/bar-:c'], ['/:a.json', '/:a.xml'], ['/(a|b)', '/(c|d)'], ['/x(\\d+)', '/x:n(\\d+)a'],
    ['/s?tab=a', '/s?tab=b'], ['/', '/#/x'], ['/docs', '/docs/*'], ['/a/b/*', '/a/:x'],
  ])('takes %s beside %s: no address fits both', (a, b) => {
    expect(refused(a, b)).toEqual([]);
  });

  it('two apps may have the same pattern, and every problem is said at once', () => {
    expect(checkMap([entry('/', 'a'), { ...entry('/', 'b'), app: 'admin' }]).ok).toBe(true);
    expect(refused('/a/', '/b/:x', '/b/:y', '/c/:x', '/c/:z')).toHaveLength(3);
  });

  it('an unlisted app is refused when the apps are given', () => {
    expect(checkMap([entry('/')], ['admin'])).toMatchObject({ ok: false, refusals: [{ reason: expect.stringContaining('web') }] });
    expect(checkMap([entry('/')], ['web']).ok).toBe(true);
  });

  it('a $ is fixed text anywhere but right after a name', () => {
    expect(refused('/a/$x', '/b/x$:id', '/c/:id(\\d+)$x')).toEqual([]);
    expect(at(['/c/:id(\\d+)$x', '/c/:slug'], '/c/7$x')).toBe('/c/:id(\\d+)$x');
  });

  it('refuses what no job can carry, and takes what is just inside', () => {
    const one = (over: Partial<MapEntry>): boolean => checkMap([{ screenId: 's', app: 'web', path: '/', ...over }]).ok;
    const long = (n: number): string => `/${'a'.repeat(n - 1)}`;
    const keys = (n: number): Record<string, null> => Object.fromEntries(Array.from({ length: n }, (_, i) => [`k${String(i)}`, null]));
    expect([one({ path: long(500) }), one({ hash: long(500) }), one({ query: { q: 'a'.repeat(500) } }), one({ query: { ['k'.repeat(100)]: null } }), one({ query: keys(20) }), one({ app: 'a'.repeat(100) })]).toEqual(Array(6).fill(true));
    expect([one({ path: long(501) }), one({ hash: long(501) }), one({ query: { q: 'a'.repeat(501) } }), one({ query: { ['k'.repeat(101)]: null } }), one({ query: keys(21) }), one({ app: 'a'.repeat(101) }), one({ app: '' })]).toEqual(Array(7).fill(false));
    // Longer than any address that is kept.
    expect(checkMap([{ screenId: 's', app: 'web', path: '/', query: Object.fromEntries(['a', 'b', 'c', 'd', 'e'].map((k) => [k, k.repeat(500)])) }])).toMatchObject({ ok: false, refusals: [{ reason: expect.stringMatching(/no address/) }] });

    const many = (n: number): MapEntry[] => Array.from({ length: n }, (_, i) => entry(`/p${String(i)}`));
    expect(checkMap(many(5000)).ok).toBe(true);
    expect(checkMap(many(5001))).toMatchObject({ ok: false, refusals: [{ entries: [], reason: expect.stringMatching(/5001 entries.*5000/) }] });
    const heavy = Array.from({ length: 5000 }, (_, i): MapEntry => ({ screenId: 's', app: 'web', path: `/p${String(i)}`, query: { a: 'x'.repeat(500), b: 'x'.repeat(500) } }));
    expect(checkMap(heavy)).toMatchObject({ ok: false, refusals: [{ entries: [], reason: expect.stringMatching(/bytes/) }] });
  });

  it('is quick for patterns that look alike, and stops saying the same of thousands', () => {
    const timed = (map: MapEntry[]): { ms: number; r: ReturnType<typeof checkMap> } => {
      // The processor's time: what else the computer does says nothing about the map.
      const from = process.cpuUsage();
      const r = checkMap(map);
      const { user, system } = process.cpuUsage(from);
      return { ms: (user + system) / 1000, r };
    };
    const siblings = (n: number, path: (i: number) => string): MapEntry[] => Array.from({ length: n }, (_, i) => entry(path(i)));
    for (const map of [
      siblings(100, (i) => `/guides/how-to-choose-the-right-place-to-stay-${String(i)}-in-:city`),
      siblings(1000, (i) => `/x/p${String(i)}-:a`),
      siblings(1000, (i) => `/x/:a-in-the-same-long-ending-${String(i)}`),
      // Each inside the one before, so nothing but the whole text tells them apart.
      siblings(400, (i) => `/x/:a${'.'.repeat(i + 1)}`),
      siblings(400, (i) => `/x/${'1'.repeat(i + 1)}(\\d+)`),
    ]) {
      const { ms, r } = timed(map);
      expect(r.ok, map[0]!.path).toBe(true);
      expect(ms, map[0]!.path).toBeLessThan(5000);
    }
    const deep = '/a'.repeat(199);
    for (const map of [
      siblings(5000, (i) => `/#/p${String(i)}-:a`),
      siblings(2000, (i) => `/#${deep}/${String(i)}`),
      siblings(2000, (i) => `${deep}/${String(i)}`),
      siblings(500, (i) => `/#${deep}/${String(i)}-:a`),
      siblings(500, (i) => `/#/:x${'/a'.repeat(98)}/${String(i)}${'/a'.repeat(98)}/:y`),
    ]) {
      const { ms, r } = timed(map);
      expect(r.ok, patternText(map[0]!)).toBe(true);
      expect(ms, patternText(map[0]!)).toBeLessThan(5000);
    }
    const { ms, r } = timed(siblings(3000, () => '/x/:a'));
    expect(ms).toBeLessThan(5000);
    expect(!r.ok && [r.refusals.length, r.more]).toEqual([100, true]);
  }, 60_000);

  it('decides as a walk through both patterns, character by character, does', () => {
    let seed = 7;
    const pick = <T>(of: readonly T[]): T => of[(seed = (seed * 48271) % 2147483647) % of.length]!;
    const text = (): string => Array.from({ length: pick([0, 0, 1, 2, 3]) }, () => pick(['a', 'b', '1', '2'])).join('');
    const some = (): Texts => (pick([0, 1, 2]) === 0 ? { words: new Set([text(), text(), text()].slice(0, pick([1, 2, 3])).map((w) => w || 'a')) } : { start: text(), middle: pick(['any', 'digit'] as const), end: text() });
    const found = new Set<string>();
    for (let i = 0; i < 20_000; i++) {
      const [a, b] = [some(), some()];
      const r = relationOf(a, b);
      found.add(r);
      if (r !== walk(languageOf(a), languageOf(b))) expect.fail(`${r}: ${JSON.stringify([a, b].map((t) => ('words' in t ? [...t.words] : t)))}`);
    }
    expect([...found].sort()).toEqual(['crossing', 'disjoint', 'narrower', 'same', 'wider']);
  });
});

describe('the address of a visit', () => {
  const JWT = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.abcDEF123';
  it('is scrubbed like any address, and keeps a # route, scrubbed too', () => {
    expect(scrubAddress(`${SITE}/groups/7?tab=a&token=abc#/people/9?view=b`)).toBe(`${SITE}/groups/7?tab=a&token=…#/people/9?view=b`);
    expect(scrubAddress(`${SITE}/#/invite/0b5c3c7e-1111-4222-8333-444455556666?code=1`)).toBe(`${SITE}/#/invite/…?code=…`);
    expect(scrubAddress(`${SITE}/#!/s/${JWT}`)).toBe(`${SITE}/#/s/…`);
    expect(withSecretPathSegments(['w'], () => scrubAddress(`${SITE}/#/w/AbCd1234`))).toBe(`${SITE}/#/w/…*`);
    expect(scrubAddress(`https://me:pw@books.test/a#/b`)).toBe(`${SITE}/a#/b`);
  });

  it('keeps no other fragment: a token may be in one', () => {
    for (const f of ['contact', `access_token=${JWT}`, '', '?x=1']) expect(scrubAddress(`${SITE}/a#${f}`), f).toBe(`${SITE}/a`);
  });

  it('is the same when it is scrubbed twice', () => {
    for (const a of [`${SITE}/invite/${JWT}?token=x#/s/${JWT}?code=1`, `${SITE}/über?q=a b#/ü/1`]) expect(scrubAddress(scrubAddress(a)), a).toBe(scrubAddress(a));
  });

  it('keeps the words the map itself has, which are no secret however long, so a page with a long name can be placed', () => {
    const map = entries('/blog/how-we-rebuilt-our-search-index', '/blog/:slug', '/list?state=open');
    const long = `${SITE}/blog/how-we-rebuilt-our-search-index`;
    expect(scrubAddress(long)).toBe(`${SITE}/blog/…`);
    const kept = (address: string): string => scrubAddress(address, wordsOf(map));
    expect(kept(long)).toBe(long);
    expect(place(map, kept(long))).toMatchObject({ screenId: '/blog/how-we-rebuilt-our-search-index' });
    expect(kept(`${SITE}/blog/another-post-with-a-very-long-name`)).toMatch(/\/blog\/…![0-9a-f]{8}$/);
    expect(kept(`${SITE}/list?state=open`)).toBe(`${SITE}/list?state=open`);
    expect(kept(`${SITE}/list?state=0p3n`)).toMatch(/\/list\?state=…![0-9a-f]{8}$/);
  });

  it('keeps the map\'s fixed text beside a parameter, and only that', () => {
    const map = entries('/r/quarterly-financial-report-:n', '/r/:x', '/i/monthly-invoice-for-order-(\\d+)', '/i/:x', '/f/:name-exported-as-a-spreadsheet.csv');
    const kept = (address: string): string => scrubAddress(`${SITE}${address}`, wordsOf(map)).slice(SITE.length);
    const on = (address: string): string => { const p = place(map, `${SITE}${kept(address)}`); return p.placed ? p.screenId : p.why; };
    expect(kept('/r/quarterly-financial-report-7')).toBe('/r/quarterly-financial-report-7');
    expect(on('/r/quarterly-financial-report-7')).toBe('/r/quarterly-financial-report-:n');
    expect(on('/i/monthly-invoice-for-order-12')).toBe('/i/monthly-invoice-for-order-(\\d+)');
    expect(kept('/f/ab-exported-as-a-spreadsheet.csv')).toBe('/f/…-exported-as-a-spreadsheet.csv');
    // What stands for the parameter is no word of the map: it goes, unless it is a short number.
    expect(kept('/r/quarterly-financial-report-AbC9dEf')).toBe('/r/quarterly-financial-report-…');
    expect(on('/r/quarterly-financial-report-AbC9dEf')).toBe('/r/quarterly-financial-report-:n');
    expect(kept(`/r/quarterly-financial-report-${'1'.repeat(30)}`)).toBe('/r/quarterly-financial-report-…');
    expect(withSecretPathSegments(['r'], () => kept('/r/quarterly-financial-report-7'))).toBe('/r/quarterly-financial-report-…*');
    for (const a of ['/r/quarterly-financial-report-7', '/r/quarterly-financial-report-AbC9dEf']) expect(kept(kept(a))).toBe(kept(a));
  });

  describe('what was hidden says which of the map\'s words it was not', () => {
    const on = (map: MapEntry[], address: string): string => { const p = place(map, address); return p.placed ? p.screenId : p.why; };
    const JWT_PATH = `${SITE}/r/${JWT}`;

    it('so another value of a scrubbed key is placed, and one scrubbed before the map had the value may be it', () => {
      const before = entries('/list', '/list?state=open');
      const after = entries('/list', '/list?state=open', '/list?state=closed');
      const closed = `${SITE}/list?state=closed`;
      expect(on(before, scrubAddress(closed, wordsOf(before)))).toBe('/list');
      expect(on(after, scrubAddress(closed, wordsOf(after)))).toBe('/list?state=closed');
      expect(on(after, scrubAddress(`${SITE}/list?state=gone`, wordsOf(after)))).toBe('/list');
      // Scrubbed with the words of the older map: it was not `open`, and may have been `closed`.
      expect(on(after, scrubAddress(closed, wordsOf(before)))).toBe('tie');
      expect(place(entries('/list?state=open', '/list?state=closed'), scrubAddress(closed, wordsOf(before)))).toEqual({ placed: false, why: 'tie', screenIds: ['/list?state=closed'] });
      // Whichever it was, it was the one screen.
      expect(place(after.map((e) => ({ ...e, screenId: 'one' })), scrubAddress(closed))).toMatchObject({ placed: true, screenId: 'one' });
      expect(on(after, scrubAddress(closed))).toBe('tie');
      // A map that lost a value, and one that asks for it on another page, change nothing.
      expect(on(entries('/list'), scrubAddress(closed, wordsOf(after)))).toBe('/list');
      expect(on(entries('/list', '/list?state=open', '/other?state=x'), scrubAddress(closed, wordsOf(before)))).toBe('/list');
      expect(on([...before, ...entries('/list?view=x')], scrubAddress(closed, wordsOf(before)))).toBe('/list');
    });

    it('and the same for a segment of the path', () => {
      const before = entries('/r/:x', '/r/quarterly-financial-report-overview');
      const after = [...before, ...entries('/r/annual-financial-report-overview')];
      const annual = `${SITE}/r/annual-financial-report-overview`;
      expect(on(before, scrubAddress(annual, wordsOf(before)))).toBe('/r/:x');
      expect(on(before, scrubAddress(JWT_PATH, wordsOf(before)))).toBe('/r/:x');
      expect(on(after, scrubAddress(annual, wordsOf(before)))).toBe('tie');
      expect(on(after, scrubAddress(annual, wordsOf(after)))).toBe('/r/annual-financial-report-overview');
      expect(on(after, scrubAddress(annual))).toBe('tie');
      // Hidden beside a parameter's fixed text, before the map named the page.
      const beside = entries('/r/quarterly-financial-report-:n', '/r/:x');
      const kept = scrubAddress(`${SITE}/r/quarterly-financial-report-overview`, wordsOf(beside));
      expect(on(beside, kept)).toBe('/r/quarterly-financial-report-:n');
      expect(on([...beside, ...entries('/r/quarterly-financial-report-overview')], kept)).toBe('tie');
    });

    it('and for a segment that is hidden for its place, whatever it is', () => {
      const [before, after] = [entries('/w/:id'), entries('/w/:id', '/w/new')];
      const kept = (address: string, map?: MapEntry[]): string => withSecretPathSegments(['w'], () => scrubAddress(`${SITE}${address}`, map && wordsOf(map)));
      expect(on(after, kept('/w/new', before))).toBe('tie');
      expect(on(after, kept('/w/new'))).toBe('tie');
      expect(on(after, kept('/w/AbCd1234', after))).toBe('/w/:id');
      expect(on(after, kept('/w/new', after))).toBe('/w/new');
    });

    it('scrubbed again it says the same, and no more: nobody knows any longer what it was', () => {
      const map = entries('/list', '/list?state=open', '/r/:x', '/r/quarterly-financial-report-overview', '/w/new', '/w/:id');
      const words = wordsOf(map);
      for (const raw of [`${SITE}/list?state=closed`, JWT_PATH, `${SITE}/w/x?token=1#/r/${JWT}?state=2`]) {
        for (const first of [undefined, words]) {
          const once = withSecretPathSegments(['w'], () => scrubAddress(raw, first));
          for (const again of [undefined, words]) expect(withSecretPathSegments(['w'], () => scrubAddress(once, again)), `${raw} ${String(first !== undefined)} ${String(again !== undefined)}`).toBe(once);
        }
      }
    });

    it('holds nothing of what was hidden, and a person reads it without the marks', () => {
      const map = entries('/r/:x', '/r/quarterly-financial-report-overview', '/list?state=open');
      const a = scrubAddress(`${SITE}/r/${JWT}/x?state=${JWT}&b=1#/r/${JWT}`, wordsOf(map));
      const other = scrubAddress(`${SITE}/r/${'z'.repeat(40)}/x?state=closed&b=1#/r/${'y'.repeat(40)}`, wordsOf(map));
      expect(a).toBe(other);
      expect(withoutMarks(a)).toBe(`${SITE}/r/…/x?state=…&b=1#/r/…`);
      expect(withoutMarks(`${SITE}/w/…*?a=…#/x-…-y!0123abcd`)).toBe(`${SITE}/w/…?a=…#/x-…-y`);
      expect(withoutMarks(`${SITE}/a!b*?x=1!`)).toBe(`${SITE}/a!b*?x=1!`);
    });

    it('a text made to look like a mark hides no secret', () => {
      expect(scrubAddress(`${SITE}/r/${JWT}…!0123abcd`)).not.toContain('eyJ');
      expect(scrubAddress(`${SITE}/r?token=${JWT}…!0123abcd`)).not.toContain('eyJ');
      expect(scrubAddress(`${SITE}/r?token=…!abcSecret1`)).toBe(`${SITE}/r?token=…`);
    });

    it('is left out where the map has too many words for one place, and nobody can tell then', () => {
      const map = [...entries('/r/:x'), ...Array.from({ length: 101 }, (_, i) => entry(`/r/quarterly-financial-report-${'x'.repeat(i)}`))];
      const a = scrubAddress(JWT_PATH, wordsOf(map));
      expect(a).toBe(`${SITE}/r/…`);
      expect(on(map, a)).toBe('tie');
    });
  });

  it('one that is too long loses values, never a key or its # route', () => {
    const map = entries('/', '/#/groups/:id', '/?f#/groups/:id');
    const long = 'word '.repeat(600);
    const a = scrubAddress(`${SITE}/?f=${long}&g=1#/groups/7?h=${long}`);
    expect(a).toBe(`${SITE}/?f=…&g=1#/groups/7?h=…`);
    expect(place(map, a)).toMatchObject({ screenId: '/?f#/groups/:id' });
    // Only as many as it takes, the longest first.
    expect(scrubAddress(`${SITE}/?f=${'ab '.repeat(200)}&g=${long}`)).toBe(`${SITE}/?f=${'ab%20'.repeat(200)}&g=…`);
  });

  it('one that cannot be kept whole says so, and is on no screen', () => {
    const map = entries('/', '/:a', '/*', '/#/x');
    const words = 'a b/'.repeat(600);
    for (const raw of [`${SITE}/${words}`, `${SITE}/#/${words}`, `${SITE}/?${Array.from({ length: 600 }, (_, i) => `key${String(i)}=1`).join('&')}#/x`, `${SITE}/${'a b'.repeat(900)}`]) {
      const a = scrubAddress(raw);
      expect(a.length).toBeLessThanOrEqual(2000);
      expect(a.endsWith('#…')).toBe(true);
      expect(scrubAddress(a)).toBe(a);
      expect(place(map, a)).toEqual({ placed: false, why: 'no_match' });
    }
  });
});
