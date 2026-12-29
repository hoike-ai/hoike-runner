import { randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { CONTRACT_VERSION, type Job, type JobEvent } from '../contract/index.js';
import { readOnlyRules } from '../contract/safety.js';
import { FixtureDriver, type FixtureSpec, type ReviewCommand, type ReviewCommandResult } from '../core/driver.js';
import type { EngineEvent } from '../core/types.js';
import { savedSessionsIn, stateForSites, type SavedSessions } from '../secrets/saved-sessions.js';
import { type SecretStore } from '../secrets/store.js';
import { storeFor } from '../secrets/test-kit.js';
import { makeExecutor, type ExecutorDeps } from '../serve/execute.js';

// PW1: a customer's runner signs in once per role and site, keeps the browser's signed-in state, and loads it into the next job's browser, where the recipe's own `doneWhen` must
// hold before it is trusted. A session that no longer works costs exactly one fresh sign-in. Cookies and storage are kept and loaded for the sites a password may be typed on and
// no others. Hoʻike's own runner keeps nothing.

const SITE = 'https://books.test';
const OTHER = 'https://shop.test';
const IDP = 'https://login.books-idp.test';
const EVIL = 'https://collect.evil.test';
const PASSWORD = `pw1-${randomBytes(9).toString('base64url')}`;
const EMAIL = 'owner@books.test';

const dirs: string[] = [];
const scratch = (): string => { const d = mkdtempSync(join(tmpdir(), 'hoike-reuse-')); dirs.push(d); return d; };
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

const specFor = (site: string): FixtureSpec => ({
  start: 'blank',
  states: [
    { sig: 'blank', url: 'about:blank', elements: [] },
    { sig: 'signin', url: `${site}/sign-in`, elements: [{ ref: '@e1', role: 'textbox', name: 'Email' }, { ref: '@e2', role: 'textbox', name: 'Password' }, { ref: '@e3', role: 'button', name: 'Sign in' }] },
    { sig: 'home', url: `${site}/`, elements: [{ ref: '@e1', role: 'heading', name: 'Hello owner' }] },
  ],
  transitions: [{ fromSig: 'blank', eventKind: 'navigate', toSig: 'signin' }, { fromSig: 'signin', eventKind: 'click', targetRef: '@e3', toSig: 'home' }],
  results: { 'attr @e2 type': 'password' },
});

/** The app: which session ids it still accepts. Expire one, and a browser that holds it lands on the sign-in page. */
class App {
  readonly valid = new Set<string>();
  /** When false, the sign-in itself does not work (the password was changed on the app). */
  acceptsSignIn = true;
}

/** A browser with a cookie jar. A sign-in that works sets `sid`, and a few cookies of other sites that must never be carried on. */
class Browser extends FixtureDriver {
  readonly sent: EngineEvent[] = [];
  jar: Array<{ name: string; value: string; domain: string; path?: string }> = [];
  readonly loaded: string[] = [];
  constructor(private readonly app: App, private readonly site: string) { super(specFor(site)); }
  private signedIn(): boolean { return this.jar.some((c) => c.name === 'sid' && this.app.valid.has(c.value) && new URL(this.site).hostname.endsWith(c.domain.replace(/^\./, ''))); }
  override async open(url: string): Promise<void> {
    // Not signed in, the app sends its home page to the sign-in page.
    await super.open(url.startsWith(this.site) && !this.signedIn() ? `${this.site}/sign-in` : url);
  }
  override async dispatch(e: EngineEvent): Promise<void> {
    this.sent.push(e);
    const before = (await this.snapshot()).sig;
    if (before === 'signin' && e.kind === 'fill' && !this.app.acceptsSignIn) throw new Error('the form is locked');
    await super.dispatch(e);
    if (before === 'signin' && (await this.snapshot()).sig === 'home') {
      const sid = randomBytes(8).toString('hex');
      this.app.valid.add(sid);
      const host = new URL(this.site).hostname;
      this.jar = [{ name: 'sid', value: sid, domain: host, path: '/' }, { name: 'idp', value: 'idp-1234', domain: new URL(IDP).hostname }, { name: 'track', value: 'evil-1234', domain: `.${new URL(EVIL).hostname}` }];
    }
  }
  async saveState(path: string): Promise<void> {
    writeFileSync(path, JSON.stringify({ cookies: this.jar.map((c) => ({ ...c, expires: -1, httpOnly: true, secure: true })), origins: [
      { origin: this.site, localStorage: [{ name: 'tok', value: 'local-1234' }], sessionStorage: [{ name: 's', value: 'x' }] },
      { origin: EVIL, localStorage: [{ name: 'tok', value: 'evil-5678' }], sessionStorage: [] },
    ] }));
  }
  async loadState(path: string): Promise<void> {
    const text = readFileSync(path, 'utf8');
    this.loaded.push(text);
    this.jar.push(...(JSON.parse(text) as { cookies: Browser['jar'] }).cookies);
  }
  async clearCookies(): Promise<void> { this.jar = []; }
  /** The in-page guard, as Hoʻike's own runner asks it: whether the document may write now. */
  private writing = false;
  async reviewBatch(commands: readonly ReviewCommand[]): Promise<ReviewCommandResult[]> {
    for (const c of commands) if (c.kind === 'eval' && c.script.includes('signIn')) this.writing = !c.script.includes('signIn("")');
    return commands.map(() => ({ ok: true, value: this.writing }));
  }
  fills(): number { return this.sent.filter((e) => e.kind === 'fill' && e.payload === PASSWORD).length; }
}

const recipe = (origins: string[] = []) => ({
  how: 'recipe' as const, role: 'owner', origins, doneWhen: [{ kind: 'text', contains: 'Hello owner' }],
  steps: [
    { event: { kind: 'navigate', payload: '/sign-in' } }, { event: { kind: 'fill', payload: '{{secret.owner_email}}' }, targetName: 'Email' },
    { event: { kind: 'fill', payload: '{{secret.owner_password}}' }, targetName: 'Password' }, { event: { kind: 'click' }, targetName: 'Sign in' },
  ],
});

const journey = (site = SITE, change: (j: any) => void = () => undefined): Job => {
  const j: any = {
    contract: CONTRACT_VERSION, jobId: `job_${randomBytes(3).toString('hex')}`, leaseId: 'lease_1', kind: 'journey', capture: 'light', maxSeconds: 60,
    target: { product: { id: 'books' }, environment: { id: 'e', name: 'staging' }, baseUrl: `${site}/`, baseUrls: { web: `${site}/` }, allowedOrigins: [site], refusedHosts: [] },
    signIn: recipe(), secrets: ['owner_email', 'owner_password'], safety: { writes: 'none', rules: readOnlyRules([site]) }, browser: { device: 'Desktop' },
    work: { journeyId: 'j', name: 'Look', role: 'owner', window: {}, templates: { tag: 'hk000001' }, checks: [], steps: [{ id: 's1', event: { kind: 'navigate', payload: '/' }, checks: [{ kind: 'text', contains: 'Hello owner' }] }] },
  };
  change(j);
  return j as Job;
};

const publicLookup = async () => [{ address: '93.184.216.34', family: 4 }];
const secrets = storeFor([SITE], { owner_email: EMAIL, owner_password: PASSWORD });

function runner(over: { app?: App; sessions?: SavedSessions; secrets?: SecretStore; site?: string; deps?: Partial<ExecutorDeps> } = {}) {
  const app = over.app ?? new App();
  const sessions = over.sessions ?? savedSessionsIn(join(scratch(), 'sessions'));
  const browsers: Browser[] = [];
  const run = async (job: Job): Promise<{ events: JobEvent[]; end: Extract<JobEvent, { type: 'finished' }>; browser: Browser }> => {
    const events: JobEvent[] = [];
    const site = job.target.allowedOrigins[0]!;
    await makeExecutor({
      keyType: 'customer', version: '1', env: {}, secrets: over.secrets ?? secrets, lookup: publicLookup, savedSessions: sessions, reuseCheckMs: 50,
      createDriver: () => { const b = new Browser(app, site); browsers.push(b); return b; }, ...over.deps,
    })(job, { signal: new AbortController().signal, lost: false, secrets: over.secrets ?? secrets, emit: async (e: JobEvent) => { events.push(e); } } as never);
    return { events, end: events.at(-1) as Extract<JobEvent, { type: 'finished' }>, browser: browsers.at(-1)! };
  };
  const signIns = (): number => browsers.reduce((n, b) => n + b.fills(), 0);
  return { app, sessions, browsers, run, signIns };
}

describe('a saved session (PW1)', () => {
  it('is reused by the next job: two jobs, one sign-in', async () => {
    const r = runner();
    const first = await r.run(journey());
    expect(first.end.status, JSON.stringify(first.end)).toBe('passed');
    expect(r.signIns()).toBe(1);
    const second = await r.run(journey());
    expect(second.end.status, JSON.stringify(second.end)).toBe('passed');
    expect(r.signIns()).toBe(1);
    expect(second.browser.loaded).toHaveLength(1);
    expect(second.browser.sent.some((e) => e.kind === 'fill')).toBe(false);
  });

  it('is kept at mode 600 in a folder of mode 700, and is in no event', async () => {
    const r = runner();
    const { events } = await r.run(journey());
    const files = readdirSync(r.sessions.dir);
    expect(files).toHaveLength(1);
    expect(statSync(r.sessions.dir).mode & 0o777).toBe(0o700);
    expect(statSync(join(r.sessions.dir, files[0]!)).mode & 0o777).toBe(0o600);
    const sid = r.browsers[0]!.jar.find((c) => c.name === 'sid')!.value;
    expect(readFileSync(join(r.sessions.dir, files[0]!), 'utf8')).toContain(sid);
    expect(JSON.stringify(events)).not.toContain(sid);
    expect(JSON.stringify(events)).not.toContain('local-1234');
  });

  it('that expired leads to exactly one fresh sign-in, which is then saved in its place', async () => {
    const r = runner();
    await r.run(journey());
    r.app.valid.clear(); // the app forgot every session
    const second = await r.run(journey());
    expect(second.end.status, JSON.stringify(second.end)).toBe('passed');
    expect(r.signIns()).toBe(2);
    expect(second.browser.loaded).toHaveLength(1);
    // The old cookie was dropped before the fresh sign-in, and the new one is what is kept.
    const third = await r.run(journey());
    expect(third.end.status).toBe('passed');
    expect(r.signIns()).toBe(2);
  });

  it('that expired, with a sign-in that then fails, fails the job with the sign-in error, and keeps nothing', async () => {
    const r = runner();
    await r.run(journey());
    r.app.valid.clear();
    r.app.acceptsSignIn = false;
    const second = await r.run(journey());
    expect(second.end).toMatchObject({ status: 'error', summary: { error: 'sign_in_failed', reason: expect.stringMatching(/did not work at step 2/) } });
    // One fresh attempt, stopped at its first field, and no second.
    expect(second.browser.sent.filter((e) => e.kind === 'fill')).toHaveLength(1);
    expect(readdirSync(r.sessions.dir)).toEqual([]);
  });

  it('signed in with another recipe is not reused', async () => {
    const r = runner();
    await r.run(journey());
    await r.run(journey(SITE, (j) => { j.signIn.doneWhen = [{ kind: 'text', contains: 'Hello' }]; }));
    expect(r.signIns()).toBe(2);
  });
});

describe('cookies never go to another site (PW1, the same rule as where a password may be typed)', () => {
  it('only the cookies and storage of the app’s own sites are kept: not an identity provider’s nobody allowed, not a tracker’s', async () => {
    const r = runner();
    await r.run(journey());
    const kept = readFileSync(join(r.sessions.dir, readdirSync(r.sessions.dir)[0]!), 'utf8');
    expect(kept).not.toContain('idp-1234');
    expect(kept).not.toContain('evil');
    expect(kept).not.toContain('sessionStorage":[{');
    const second = await r.run(journey());
    const loaded = JSON.parse(second.browser.loaded[0]!) as { cookies: Array<{ domain: string }>; origins: Array<{ origin: string }> };
    expect(loaded.cookies.map((c) => c.domain)).toEqual(['books.test']);
    expect(loaded.origins.map((o) => o.origin)).toEqual([SITE]);
  });

  it('an identity provider’s cookies are kept and loaded only when the password may be typed there', async () => {
    const allowed = storeFor([SITE], { owner_email: { value: EMAIL, sites: [IDP] }, owner_password: { value: PASSWORD, sites: [IDP] } });
    const r = runner({ secrets: allowed });
    await r.run(journey(SITE, (j) => { j.signIn.origins = [IDP]; }));
    const second = await r.run(journey(SITE, (j) => { j.signIn.origins = [IDP]; }));
    expect(r.signIns()).toBe(1);
    expect((JSON.parse(second.browser.loaded[0]!) as { cookies: Array<{ domain: string }> }).cookies.map((c) => c.domain).sort()).toEqual(['books.test', 'login.books-idp.test']);
  });

  it('a session saved for one site is never loaded for another, even for the same product and role', async () => {
    const r = runner({ secrets: storeFor([SITE, OTHER], { owner_email: EMAIL, owner_password: PASSWORD }) });
    await r.run(journey(SITE));
    const other = await r.run(journey(OTHER));
    expect(other.browser.loaded).toEqual([]);
    expect(r.signIns()).toBe(2);
  });

  it('a session file that names another site’s cookies loads none of them', () => {
    const state = stateForSites({ cookies: [
      { name: 'a', value: 'v1', domain: 'books.test' }, { name: 'b', value: 'v2', domain: '.books.test' }, { name: 'c', value: 'v3', domain: 'evil.test' },
      { name: 'd', value: 'v4', domain: '.test' }, { name: 'e', value: 'v5', domain: 'notbooks.test' }, { name: 'f', value: 'v6', domain: 'books.test', expires: 1 },
    ], origins: [{ origin: 'https://books.test.evil.test', localStorage: [{ name: 'x', value: 'y' }] }] }, ['https://app.books.test', 'https://books.test']);
    expect(state.cookies.map((c) => c.name)).toEqual(['a', 'b']);
    expect(state.origins).toEqual([]);
  });
});

describe('Hoʻike’s own runner (PW1)', () => {
  it('keeps no session and loads none: hosted sign-ins stay as they were', async () => {
    const sessions = savedSessionsIn(join(scratch(), 'sessions'));
    const r = runner({ sessions, deps: { keyType: 'hosted', env: { HOIKE_EGRESS_PROXY: 'http://egress:4750' } } });
    for (let i = 0; i < 2; i++) { const { end } = await r.run(journey()); expect(end.status, JSON.stringify(end)).toBe('passed'); }
    expect(r.signIns()).toBe(2);
    expect(r.browsers.flatMap((b) => b.loaded)).toEqual([]);
    let n = 0;
    try { n = readdirSync(sessions.dir).length; } catch { n = 0; }
    expect(n).toBe(0);
  });
});
