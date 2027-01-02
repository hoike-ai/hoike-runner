import { describe, expect, it } from 'vitest';
import { checkMap, type MapEntry } from '../map/index.js';
import type { LookupAll } from '../net/public-address.js';
import { CONTRACT_VERSION, acceptEvent, acceptJob, claimRequestSchema, readOnlyRules, sessionAnswerSchema, signInNamesResponseSchema } from './index.js';

// Contract 12: the product's map in the job, checks and expected screens by screen id, the visits and skipped places in the results, and the `reach` job.

const SITE = 'https://books.test';
const lookup: LookupAll = async () => [{ address: '93.184.216.34', family: 4 }];
type Raw = Record<string, any>; // a message as it arrives: not yet checked

const SCREEN = 'scr_0123456789abcdef';
const OTHER = 'scr_fedcba9876543210';
const map = { revisionId: 'map_1', entries: [{ screenId: OTHER, app: 'web', path: '/books/new' }, { screenId: SCREEN, app: 'web', path: '/books/:id', hash: '/notes/:note', query: { tab: 'notes', page: null } }] };

const job = (change: (j: Raw) => void = () => undefined): Raw => {
  const j: Raw = {
    contract: CONTRACT_VERSION, jobId: 'jr_1', leaseId: 'lease_1', kind: 'journey', capture: 'full', maxSeconds: 600,
    target: { product: { id: 'books' }, environment: { id: 'env', name: 'staging' }, baseUrl: SITE, baseUrls: { web: SITE }, allowedOrigins: [SITE], refusedHosts: [] },
    signIn: { how: 'visitor', role: 'anonymous' }, safety: { writes: 'none', rules: readOnlyRules([SITE]) }, browser: { device: 'Desktop' },
    work: {
      journeyId: 'j1', name: 'Look at a book', role: 'anonymous', window: {}, templates: { tag: 'hk000001' }, checks: [],
      steps: [{ event: { kind: 'navigate', payload: '/books' } }, { event: { kind: 'click' }, targetName: 'Dune' }],
    },
  };
  change(j);
  return j;
};
/** What is wrong with a job, or the job as it was read. */
const read = async (raw: Raw): Promise<string | Raw> => {
  const r = await acceptJob(raw, { keyType: 'hosted', lookup });
  return r.ok ? (r as unknown as { job: Raw }).job : r.message;
};
const sent = (raw: Raw): Raw => JSON.parse(JSON.stringify(raw)) as Raw;

const event = (over: Raw): Raw => ({ contract: CONTRACT_VERSION, jobId: 'jr_1', ...over });
const step = (over: Raw = {}): Raw => event({ type: 'step', step: 0, status: 'pass', action: 'Open a page', diffs: [], checks: [], screenChecks: [], writes: [], times: { started: 1, judged: 2, ended: 3 }, ...over });
const finished = (over: Raw = {}): Raw => event({ type: 'finished', at: 9, status: 'passed', summary: { steps: 1 }, usage: { browserSeconds: 1, bytesCaptured: 0, bytesUploaded: 0, picturesTaken: 0, picturesKept: 0, bytesRecorded: 0 }, ...over });
const visit = {
  at: 5, address: `${SITE}/books/…?tab=notes#/notes/7`, title: 'Dune', sig: 'v2:abc',
  elements: [{ role: 'link', name: 'Home', region: [{ role: 'navigation' }] }],
  links: [{ to: `${SITE}/`, element: { role: 'link', name: 'Home', region: [{ role: 'navigation' }], ordinal: 1 } }],
  picture: { kept: 'none', reason: 'the browser closed' },
};

describe('a job with the product\'s map', () => {
  it('comes through as it was sent, whatever the kind of job', async () => {
    for (const raw of [
      job((j) => { j.map = map; }),
      job((j) => { j.map = { revisionId: 'map_1', entries: [] }; }),
      job((j) => { j.map = map; j.kind = 'crawl'; j.work = { role: 'anonymous', startUrls: [SITE], stopWhenFull: true, checks: [] }; }),
      job((j) => { j.map = map; j.kind = 'session'; j.work = { role: 'anonymous', idleSeconds: 60 }; }),
    ]) expect(await read(sent(raw))).toEqual(raw);
  });

  it('is refused for a pattern the matcher does not read, with its reason', async () => {
    const bad = await read(job((j) => { j.map = { revisionId: 'map_1', entries: [{ screenId: SCREEN, app: 'web', path: '/books/:id?' }] }; }));
    expect(bad).toMatch(/work|map/);
    expect(bad).toMatch(/two entries/);
    expect(await read(job((j) => { j.map = { ...map, position: 1 }; }))).toMatch(/position/);
  });

  it('carries every map that checkMap takes: the limits are the same', async () => {
    const long = { screenId: SCREEN, app: 'a'.repeat(100), path: `/${'a'.repeat(499)}`, hash: `/${'b'.repeat(499)}`, query: { q: 'c'.repeat(500), ['k'.repeat(100)]: null } };
    const over = [{ path: `${long.path}a` }, { hash: `${long.hash}b` }, { query: { q: 'c'.repeat(501) } }, { query: { ['k'.repeat(101)]: null } }, { app: 'a'.repeat(101) }, { query: Object.fromEntries(Array.from({ length: 21 }, (_, i) => [`k${String(i)}`, null])) }];
    for (const [entries, ok] of [[[long], true], ...over.map((o) => [[{ ...long, ...o }], false])] as Array<[MapEntry[], boolean]>) {
      expect(checkMap(entries).ok).toBe(ok);
      expect(typeof await read(job((j) => { j.map = { revisionId: 'map_1', entries }; })), JSON.stringify(entries).slice(0, 80)).toBe(ok ? 'object' : 'string');
    }
  });

  it('checks a screen by its id, and by nothing else', async () => {
    const byId = { screenId: SCREEN, name: 'Book', navHasNames: ['Home'], formHasControls: ['textbox'] };
    const good = job((j) => { j.work.checks = [byId]; });
    expect(await read(sent(good))).toEqual(good);
    for (const c of [{ name: 'Book' }, { route: '/books/:id', role: 'anonymous' }, { ...byId, route: '/books/:id' }]) expect(typeof await read(job((j) => { j.work.checks = [c]; }))).toBe('string');
  });

  it('says which screen a step should land on, by the map or as an ad hoc one', async () => {
    const expects = [{ step: 0, screenId: OTHER }, { step: 1, screenId: SCREEN, adHoc: true }];
    const good = job((j) => { j.map = map; j.work.expects = expects; });
    expect(await read(sent(good))).toEqual(good);
    expect(await read(job((j) => { j.work.expects = [expects[1]]; }))).toBeTypeOf('object');
    // Nothing could judge it: the runner would have to take any page.
    expect(await read(job((j) => { j.work.expects = expects; }))).toMatch(/map/);
    // No page could be it.
    expect(await read(job((j) => { j.map = { ...map, entries: [map.entries[0]] }; j.work.expects = [{ step: 0, screenId: SCREEN }]; }))).toMatch(/scr_0123456789abcdef.*map/);
    expect(await read(job((j) => { j.map = map; j.work.expects = [{ step: 2, screenId: SCREEN }]; }))).toMatch(/outside/);
    expect(await read(job((j) => { j.map = map; j.work.expects = [expects[0], expects[0]]; }))).toMatch(/two/);
  });
});

describe('the reach job', () => {
  const reach = (change: (j: Raw) => void = () => undefined): Raw => job((j) => { j.kind = 'reach'; j.capture = 'light'; j.work = { role: 'anonymous' }; change(j); });

  it('opens the environment as a visitor, and a runner may offer to do it', async () => {
    expect(await read(sent(reach()))).toEqual(reach());
    expect(claimRequestSchema.safeParse({ contract: CONTRACT_VERSION, runner: { version: '1.0.0' }, kinds: ['reach'], free: 1, waitMs: 0 }).success).toBe(true);
  });

  it('never writes, signs in or measures', async () => {
    for (const change of [
      (j: Raw): void => { j.safety.writes = 'scoped'; },
      (j: Raw): void => { j.capture = 'full'; },
      (j: Raw): void => { j.signIn = { how: 'recipe', role: 'anonymous', origins: [], steps: [{ event: { kind: 'navigate', payload: '/in' } }], doneWhen: [{ kind: 'text', contains: 'Hi' }] }; },
    ]) {
      const r = await acceptJob(reach(change), { keyType: 'customer', lookup });
      expect(r.ok, String(change)).toBe(false);
    }
  });

  it('ends with whether it got there, and why not', () => {
    for (const r of [{ ok: true, address: `${SITE}/welcome` }, { ok: false, reason: 'The name books.test was not found.' }]) expect(acceptEvent(sent(finished({ reach: r })))).toMatchObject({ ok: true, event: { reach: r } });
    expect(acceptEvent(finished({ reach: { ok: false } }))).toMatchObject({ ok: false, code: 'invalid' });
  });
});

describe('what a job saw', () => {
  it('a step carries the pages it visited, and comes through as it was sent', () => {
    const e = step({ visits: [visit, { at: 6, address: SITE, sig: 's', elements: [], links: [] }] });
    expect(acceptEvent(sent(e))).toEqual({ ok: true, event: e });
  });

  it('SAFETY: a visit has no place for what was typed, or for a page\'s contents', () => {
    for (const leak of [{ ...visit, html: '<p>' }, { ...visit, elements: [{ role: 'textbox', name: 'Password', value: 'hunter2' }] }, { ...visit, links: [{ to: SITE, element: { role: 'link' }, cookie: 'x' }] }, { ...visit, address: 'x'.repeat(2001) }]) {
      expect(acceptEvent(step({ visits: [leak] })), JSON.stringify(leak).slice(0, 80)).toMatchObject({ ok: false, code: 'invalid' });
    }
  });

  it('a crawl lists the places it did not go on from', () => {
    const e = finished({ skipped: [{ address: `${SITE}/logout`, reason: 'denied', link: 'Sign out' }, { address: `${SITE}/feed`, reason: 'unsettled' }] });
    expect(acceptEvent(sent(e))).toEqual({ ok: true, event: e });
    expect(acceptEvent(finished({ skipped: [{ address: SITE, reason: 'bored' }] }))).toMatchObject({ ok: false, code: 'invalid' });
  });

  it('a live session\'s answer carries the pages it visited', () => {
    const answer = { contract: CONTRACT_VERSION, jobId: 'ls_1', commandId: 'c1', at: 1, ok: true, kind: 'open', visits: [visit] };
    expect(sessionAnswerSchema.parse(sent(answer))).toEqual(answer);
    const { picture: _, ...bare } = visit;
    const page = { url: SITE, route: '/', sig: 's', elements: [] };
    const outcome = {
      status: 'pass', action: 'Click', before: page, after: page, checks: [], writes: [], diffs: [], recordable: { event: { kind: 'click' }, targetName: 'Dune' }, timing: { actMs: 1, waitMs: 1, totalMs: 2 },
      changes: { none: true, newScreen: false, dialogsOpened: [], dialogsClosed: [], added: [], removed: [], values: [], states: [], textAdded: [], textRemoved: [], writes: [] }, visits: [bare],
    };
    expect(sessionAnswerSchema.parse({ contract: CONTRACT_VERSION, jobId: 'ls_1', commandId: 'c1', at: 1, ok: true, kind: 'execute', outcomes: [outcome] })).toMatchObject({ outcomes: [{ visits: [bare] }] });
  });
});

it('the sign-in names a runner is told may be of one environment', () => {
  const need = { product: 'Books', role: 'owner', roleName: 'Owner', names: ['owner_password'], addresses: [{ site: 'https://books.test', main: true }], sites: ['https://login.books-idp.test'] };
  const roles = [need, { ...need, environment: { id: 'env', name: 'staging', production: false } }];
  expect(signInNamesResponseSchema.parse({ roles })).toEqual({ roles });
});
