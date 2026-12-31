import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CONTRACT_VERSION, OWN_SESSION_EXPIRED, readOnlyRules, type FinishedEvent, type Job, type JobEvent } from '../contract/index.js';
import type { SavedState } from '../core/browser-state.js';
import { FixtureDriver, type ReviewCommand, type ReviewCommandResult } from '../core/driver.js';
import { savedSessionsIn, type SavedSessions } from '../secrets/saved-sessions.js';
import { OwnWindowFailed, type OwnWindowRequest } from '../session/own-window.js';
import { makeExecutor, type ExecutorDeps } from './execute.js';

// A person's own sign-in in whole jobs: the window (a stand-in), the check that it took, and the jobs that use the session after it, until the app forgets it. The browser is a fake
// with a cookie jar, and the app sends whoever has no session it knows to its sign-in page. With real Chrome: `session/own-window.integration.test.ts`.

const SITE = 'https://books.test';
const IDP = 'https://id.books.test';
const TOKEN = 'session-token-0123456789abcdef';
const KEY = { product: 'books', role: 'leader', site: SITE };

class Browser extends FixtureDriver {
  private jar: SavedState['cookies'] = [];
  constructor(private readonly known: ReadonlySet<string>, looksSignedIn: string) {
    super({
      start: 'blank', transitions: [],
      states: [
        { sig: 'blank', url: 'about:blank', elements: [] },
        { sig: 'signin', url: `${SITE}/sign-in`, elements: [{ ref: '@e1', role: 'textbox', name: 'Email' }] },
        { sig: 'plans', url: `${SITE}/plans`, elements: [{ ref: '@e1', role: 'heading', name: 'Hello Leader' }] },
        { sig: 'open', url: `${SITE}/open`, elements: [{ ref: '@e1', role: 'heading', name: 'Anyone' }] },
      ],
    });
    this.first = looksSignedIn;
  }
  private readonly first: string;
  override async open(url: string): Promise<void> {
    const signedIn = this.jar.some((c) => this.known.has(c.value));
    await super.open(url === 'about:blank' ? url : url.endsWith('/open') ? `${SITE}/open` : signedIn ? `${SITE}${this.first}` : `${SITE}/sign-in`);
  }
  async saveState(): Promise<SavedState> { return { cookies: [...this.jar], origins: [] }; }
  async loadState(state: SavedState): Promise<void> { this.jar.push(...state.cookies); }
  async clearState(): Promise<void> { this.jar = []; }
  async reviewBatch(commands: readonly ReviewCommand[]): Promise<ReviewCommandResult[]> { return commands.map(() => ({ ok: true, value: false })); }
}

const made = (token = TOKEN): SavedState => ({ cookies: [{ name: 'sid', value: token, domain: 'books.test', path: '/', expires: -1, httpOnly: true, secure: true }], origins: [] });

const common = {
  contract: CONTRACT_VERSION, leaseId: 'lease_1', capture: 'light', secrets: [], browser: { device: 'Desktop' }, safety: { writes: 'none', rules: readOnlyRules([SITE]) },
  target: { product: { id: 'books' }, environment: { id: 'e', name: 'Local' }, baseUrl: `${SITE}/`, baseUrls: { web: `${SITE}/` }, allowedOrigins: [SITE], refusedHosts: [] },
};
const signInJob = (startPath = '/plans'): Job => ({
  ...common, jobId: 'own_1', kind: 'own_sign_in', maxSeconds: 900, signIn: { how: 'own_session', role: 'leader', origins: [] }, work: { role: 'leader', roleName: 'Leader', startPath },
}) as unknown as Job;
const journey = (id = 'jr_1'): Job => ({
  ...common, jobId: id, kind: 'journey', maxSeconds: 60, signIn: { how: 'own_session', role: 'leader', origins: [IDP] },
  work: { journeyId: 'j', name: 'Look', role: 'leader', window: {}, templates: { tag: 'hk000001' }, checks: [], steps: [{ id: 's1', event: { kind: 'navigate', payload: '/plans' }, checks: [{ kind: 'text', contains: 'Hello Leader' }] }] },
}) as unknown as Job;

describe('a person signs in themselves', () => {
  let dir: string;
  let sessions: SavedSessions;
  /** The sessions the app knows. */
  let known: Set<string>;
  let windows: OwnWindowRequest[];
  let log: string[];
  /** What Hoʻike answers when it is asked whether the session may be kept, and what it was asked, with whether there was one on this computer then. */
  let hoike: { ok: true } | { ok: false; reason: string };
  let asked: Array<{ told: unknown; had: boolean }>;
  beforeEach(() => {
    hoike = { ok: true };
    asked = [];
    dir = mkdtempSync(join(tmpdir(), 'hoike-own-'));
    sessions = savedSessionsIn(join(dir, 'sessions'));
    known = new Set([TOKEN]);
    windows = [];
    log = [];
  });
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

  const run = async (job: Job, over: Partial<ExecutorDeps> = {}, heard: (e: JobEvent) => void = () => undefined, otherWindow?: string): Promise<{ events: JobEvent[]; end: FinishedEvent }> => {
    const events: JobEvent[] = [];
    await makeExecutor({
      keyType: 'customer', version: '1', env: {}, lookup: async () => [{ address: '93.184.216.34', family: 4 }], savedSessions: sessions, reuseCheckMs: 20, pageReadMs: 1, log: (l) => log.push(l),
      chrome: () => ({ ok: true, path: '/chrome' }), createDriver: () => new Browser(known, '/plans'),
      ownWindow: async (o) => { windows.push(o); return { state: made(), followed: [IDP, 'https://accounts.google.com'], sites: [IDP] }; }, ...over,
    })(job, {
      signal: new AbortController().signal, lost: false, ...(otherWindow !== undefined ? { otherWindow } : {}), emit: async (e: JobEvent) => { events.push(e); heard(e); },
      mayKeep: async (told: unknown) => { asked.push({ told, had: sessions.own(KEY) !== undefined }); return hoike; },
    } as never);
    return { events, end: events.at(-1) as FinishedEvent };
  };

  it('the window opens at the role’s first page; the session that works is kept on this computer, and no event or log line has any of it', async () => {
    const { events, end } = await run(signInJob());
    expect(end, JSON.stringify(end)).toMatchObject({ status: 'passed', ownSignIn: { ok: true, followed: [IDP, 'https://accounts.google.com'], sites: [IDP] } });
    expect(windows).toMatchObject([{ chromePath: '/chrome', address: `${SITE}/plans`, roleName: 'Leader', appOrigins: [SITE], waitMs: 780_000 }]);
    const [file, ...more] = readdirSync(sessions.dir);
    expect(more).toEqual([]);
    expect(statSync(join(sessions.dir, file!)).mode & 0o777).toBe(0o600);
    expect(readFileSync(join(sessions.dir, file!), 'utf8')).toContain(TOKEN);
    expect(JSON.stringify([events, log])).not.toContain(TOKEN);
  });

  it('the role’s jobs then use it, and one that finds it expired stops before its first step, as no failure of the app', async () => {
    await run(signInJob());
    const { events, end } = await run(journey());
    expect(end.status, JSON.stringify(end)).toBe('passed');
    expect(JSON.stringify(events)).not.toContain(TOKEN);

    known.clear();
    const after = await run(journey('jr_2'));
    expect(after.end).toMatchObject({ status: 'error', summary: { error: OWN_SESSION_EXPIRED } });
    expect(after.events.filter((e) => e.type === 'step')).toEqual([]);
  });

  it('a job of the role on a computer where nobody signed in ends the same way', async () => {
    expect((await run(journey())).end).toMatchObject({ status: 'error', summary: { error: OWN_SESSION_EXPIRED } });
  });

  it('a session the app doesn’t know, and a first page that is the same for anybody, didn’t take: it is said plainly, and nothing is kept', async () => {
    known.clear();
    expect((await run(signInJob())).end).toMatchObject({ status: 'failed', ownSignIn: { ok: false, reason: expect.stringMatching(/^The sign-in didn’t take: https:\/\/books\.test\/plans looks the same with it as without it/) } });
    known.add(TOKEN);
    expect((await run(signInJob('/open'))).end).toMatchObject({ ownSignIn: { ok: false, reason: expect.stringContaining('give the role a start path that only a signed-in person sees') } });
    expect(sessions.has({ product: 'books', role: 'leader', site: SITE })).toBe(false);
  });

  it('one that didn’t take leaves the session of before as it was', async () => {
    await run(signInJob());
    await run(signInJob(), { ownWindow: async () => ({ state: made('a-token-the-app-never-gave'), followed: [], sites: [] }) });
    expect((await run(journey())).end.status).toBe('passed');
  });

  it('Hoʻike is asked before anything is written: when it refuses, its reason is told, nothing is kept, and the session of before stays', async () => {
    hoike = { ok: false, reason: 'That sign-in went to Production.' };
    expect((await run(signInJob())).end).toMatchObject({ status: 'failed', ownSignIn: { ok: false, reason: 'That sign-in went to Production.' } });
    expect(asked).toEqual([{ told: { followed: [IDP, 'https://accounts.google.com'], sites: [IDP] }, had: false }]);
    expect(sessions.has(KEY)).toBe(false);

    hoike = { ok: true };
    await run(signInJob());
    hoike = { ok: false, reason: 'No.' };
    known.add('another-token-0123456789abcdef');
    await run(signInJob(), { ownWindow: async () => ({ state: made('another-token-0123456789abcdef'), followed: [], sites: [] }) });
    const files = readdirSync(sessions.dir);
    expect(files).toHaveLength(1);
    expect(readFileSync(join(sessions.dir, files[0]!), 'utf8')).toContain(TOKEN);
  });

  it('with a window open here already, no second one opens, and the person hears whose is', async () => {
    const { end } = await run(signInJob(), {}, undefined, 'Director');
    expect(windows).toEqual([]);
    expect(end).toMatchObject({ status: 'failed', ownSignIn: { ok: false, reason: expect.stringContaining('A sign-in window for Director is open on this computer already.') } });
  });

  it('one that didn’t take names the sites nothing was kept from', async () => {
    known.clear();
    expect((await run(signInJob())).end.ownSignIn?.reason).toContain('Nothing was kept from https://accounts.google.com: if the app needs a site to know who you are, tick it');
  });

  it('a job that ends signed out leaves the saved session as it was, and says so in the log', async () => {
    await run(signInJob());
    const [file] = readdirSync(sessions.dir);
    const before = readFileSync(join(sessions.dir, file!), 'utf8');
    // The app ends the session once the job's step is done: what the browser holds then is nobody's.
    expect((await run(journey(), {}, (e) => { if (e.type === 'step') known.clear(); })).end.status).toBe('passed');
    expect(known.size).toBe(0);
    expect(readFileSync(join(sessions.dir, file!), 'utf8')).toBe(before);
    expect(log.join('\n')).toContain('The job ended signed out, so the sign-in a person made for the role leader was not saved again. The one saved before stays.');
  });

  it('a window that was closed says why; a runner with no screen, no Chrome or nowhere to keep it opens none', async () => {
    const closed = await run(signInJob(), { ownWindow: async () => { throw new OwnWindowFailed('The browser window was closed.'); } });
    expect(closed.end).toMatchObject({ status: 'failed', ownSignIn: { ok: false, reason: 'The browser window was closed.', followed: [], sites: [] } });
    const none = [{ chrome: () => ({ ok: false as const, problem: 'Chrome isn’t installed.' }) }, { hostAccess: {} as never }, { savedSessions: undefined as never }];
    for (const over of none) expect((await run(signInJob(), over)).end.ownSignIn).toMatchObject({ ok: false, reason: expect.stringMatching(/Chrome isn’t installed|container|nowhere to keep/) });
    expect(windows).toEqual([]);
  });
});
