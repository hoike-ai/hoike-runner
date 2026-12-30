import { randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PNG } from 'pngjs';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { CONTRACT_VERSION, type Job, type JobEvent } from '../contract/index.js';
import { readOnlyRules, secretForms } from '../contract/safety.js';
import { FixtureDriver, type FixtureSpec, type ReviewCommand, type ReviewCommandResult, type ScreenshotImage } from '../core/driver.js';
import type { SavedState } from '../core/browser-state.js';
import type { EngineEvent } from '../core/types.js';
import { savedSessionsIn } from '../secrets/saved-sessions.js';
import { storeFor } from '../secrets/test-kit.js';
import { makeExecutor } from '../serve/execute.js';
import { createStepEngine } from '../steps/engine.js';
import { SessionService } from './service.js';
import { done, sessionJob } from './session.testkit.js';

// PW1: proof that a password never leaks. A sign-in with a made-up password, built at run time so no value is written in this file, against an app at its worst: it repeats the
// password in the page, in its console, in a request's address, in a cookie and in local storage. The password, in each way a page or a log may write it (`secretForms`), is
// then looked for in everything that comes out of the runner:
//   - the screenshots (the bytes sent, so any text in them too)
//   - the transcript: what a live session answers the agent
//   - the step results sent to the server (the job's events)
//   - logs: whatever this process writes to stdout, stderr or the console
//   - any trace or HAR: what a step observes of the network and console travels in its event; no file is written
//   - the saved session file, and every other file the runner leaves on disk

const PASSWORD = `${randomBytes(6).toString('base64url')} "&</${randomBytes(6).toString('hex')}`;
const EMAIL = `owner-${randomBytes(4).toString('hex')}@books.test`;
const SITE = 'https://books.test';
const secrets = storeFor([SITE], { owner_email: EMAIL, owner_password: PASSWORD });
const leaked = (text: string): string[] => [PASSWORD, EMAIL].flatMap(secretForms).filter((f) => text.includes(f));

const spec: FixtureSpec = {
  start: 'blank',
  states: [
    { sig: 'blank', url: 'about:blank', elements: [] },
    { sig: 'signin', url: `${SITE}/sign-in`, elements: [{ ref: '@e1', role: 'textbox', name: 'Email' }, { ref: '@e2', role: 'textbox', name: 'Password' }, { ref: '@e3', role: 'button', name: 'Sign in' }] },
    { sig: 'home', url: `${SITE}/`, elements: [{ ref: '@e1', role: 'heading', name: `Hello ${EMAIL}` }, { ref: '@e2', role: 'textbox', name: 'Shown', value: PASSWORD }], text: [{ text: `Your password is ${PASSWORD}`, region: [] }],
      console: [{ type: 'error', text: `signed in with ${PASSWORD}` }],
      network: [{ startedDateTime: new Date(Date.now() + 1e7).toISOString(), time: 1, request: { method: 'GET', url: `${SITE}/me?p=${encodeURIComponent(PASSWORD)}` }, response: { status: 200 } }] },
  ],
  transitions: [{ fromSig: 'blank', eventKind: 'navigate', toSig: 'signin' }, { fromSig: 'signin', eventKind: 'click', targetRef: '@e3', toSig: 'home' }],
  results: { 'attr @e2 type': 'password' },
};

/** The browser: what it typed, a picture of each page, and a state that holds the password in a cookie and in local storage, beside the session itself. */
class Leaky extends FixtureDriver {
  readonly typed: EngineEvent[] = [];
  private jar = false;
  /** The page's guard: held to reading. */
  async reviewBatch(commands: readonly ReviewCommand[]): Promise<ReviewCommandResult[]> { return commands.map(() => ({ ok: true, value: false })); }
  override async dispatch(e: EngineEvent): Promise<void> { this.typed.push(e); await super.dispatch(e); if ((await this.snapshot()).sig === 'home') this.jar = true; }
  override async open(url: string): Promise<void> { await super.open(url.startsWith(SITE) && !this.jar ? `${SITE}/sign-in` : url); }
  async screenshot(): Promise<ScreenshotImage> {
    const png = new PNG({ width: 4, height: 4 });
    png.data.fill(200);
    return { bytes: PNG.sync.write(png), contentType: 'image/png', width: 4, height: 4 };
  }
  async saveState(): Promise<SavedState> {
    return {
      cookies: [{ name: 'sid', value: 'session-1234', domain: 'books.test', path: '/' }, { name: 'echo', value: encodeURIComponent(PASSWORD), domain: 'books.test', path: '/' }],
      origins: [{
        origin: SITE, localStorage: [{ name: 'last', value: PASSWORD }, { name: 'who', value: JSON.stringify({ email: EMAIL }) }, { name: 'theme', value: 'dark' }],
        indexedDB: [{ name: 'app', version: 1, keys: [], stores: [{ name: 'form', keyPath: null, autoIncrement: false, indexes: [], records: [['last', ['object', [['typed', PASSWORD]]]], ['size', 12]] }] }],
      }],
    };
  }
  async loadState(): Promise<void> { this.jar = true; }
  async clearState(): Promise<void> { this.jar = false; }
}

const recipe = {
  how: 'recipe' as const, role: 'owner', origins: [], doneWhen: [{ kind: 'text', contains: 'Hello' }],
  steps: [
    { event: { kind: 'navigate', payload: '/sign-in' } }, { event: { kind: 'fill', payload: '{{secret.owner_email}}' }, targetName: 'Email' },
    { event: { kind: 'fill', payload: '{{secret.owner_password}}' }, targetName: 'Password' }, { event: { kind: 'click' }, targetName: 'Sign in' },
  ],
};

const journey = (): Job => ({
  contract: CONTRACT_VERSION, jobId: `job_${randomBytes(3).toString('hex')}`, leaseId: 'lease_1', kind: 'journey', capture: 'full', maxSeconds: 60,
  target: { product: { id: 'books' }, environment: { id: 'e', name: 'staging' }, baseUrl: `${SITE}/`, baseUrls: { web: `${SITE}/` }, allowedOrigins: [SITE], refusedHosts: [] },
  signIn: recipe, secrets: ['owner_email', 'owner_password'], safety: { writes: 'none', rules: readOnlyRules([SITE]) }, browser: { device: 'Desktop' },
  work: { journeyId: 'j', name: 'Look', role: 'owner', window: {}, templates: { tag: 'hk000001' }, checks: [], steps: [
    { id: 's1', event: { kind: 'navigate', payload: '/' }, checks: [{ kind: 'text', contains: 'Your password is' }] },
  ] },
} as unknown as Job);

describe('a password never leaks (PW1)', () => {
  let home: string;
  const browsers: Leaky[] = [];
  const createDriver = (): Leaky => { const b = new Leaky(spec); browsers.push(b); return b; };
  const logs = [vi.spyOn(process.stderr, 'write'), vi.spyOn(process.stdout, 'write')];
  const consoles = (['log', 'info', 'warn', 'error', 'debug'] as const).map((k) => vi.spyOn(console, k));
  const logged = (): string => [...logs, ...consoles].flatMap((l) => l.mock.calls.map((c) => c.map((x) => (x instanceof Uint8Array ? Buffer.from(x).toString('utf8') : String(x))).join(' '))).join('\n');
  const files = (dir: string): string[] => readdirSync(dir).flatMap((f) => { const p = join(dir, f); return statSync(p).isDirectory() ? files(p) : [p]; });
  const services: SessionService[] = [];

  beforeAll(() => { home = mkdtempSync(join(tmpdir(), 'hoike-noleak-')); });
  afterEach(async () => { await Promise.all(services.splice(0).map((s) => s.shutdown())); });
  afterAll(() => { rmSync(home, { recursive: true, force: true }); for (const l of [...logs, ...consoles]) l.mockRestore(); });

  it('in two jobs (a sign-in, then a reused session), and in a live session', async () => {
    const sessions = savedSessionsIn(join(home, '.config', 'hoike-runner', 'sessions'));
    const events: JobEvent[] = [];
    const pictures: Buffer[] = [];
    const execute = makeExecutor({ keyType: 'customer', version: '1', env: { HOME: home }, secrets, createDriver, lookup: async () => [{ address: '93.184.216.34', family: 4 }], savedSessions: sessions, reuseCheckMs: 50 });
    for (let i = 0; i < 2; i++) {
      await execute(journey(), {
        signal: new AbortController().signal, lost: false, emit: async (e: JobEvent) => { events.push(e); },
        keepPicture: async (p: { image: ScreenshotImage }) => { pictures.push(Buffer.from(p.image.bytes)); return { pictureId: `pic_${String(pictures.length)}`, sent: true }; },
      } as never);
    }
    const ends = events.filter((e) => e.type === 'finished');
    expect(ends.map((e) => (e as { status: string }).status), JSON.stringify(ends)).toEqual(['passed', 'passed']);
    // The sign-in happened, once: the second job reused the session.
    expect(browsers.flatMap((b) => b.typed).filter((e) => e.payload === PASSWORD)).toHaveLength(1);

    // A live session, as an agent drives it: its answers are the transcript.
    const service = new SessionService({ keyType: 'customer', env: {}, secrets, engine: createStepEngine({ pollMs: 1, env: {}, actionTimeoutMs: 200 }), createDriver });
    services.push(service);
    await service.hold(sessionJob(SITE, (j) => { j.signIn = structuredClone(recipe); j.secrets = ['owner_email', 'owner_password']; j.work.role = 'owner'; }));
    const transcript = [
      await done(service, 'open'),
      await done(service, 'execute', { steps: [{ event: { kind: 'navigate', payload: '/' } }] }),
      await done(service, 'observe', { extras: ['network', 'console', 'snapshot', 'text', 'elements', 'storage'] }),
    ];

    // The page really did show it: the search below would find it if anything passed it on.
    expect(JSON.stringify(events)).toContain('[redacted]');
    expect(JSON.stringify(transcript)).toContain('[redacted]');

    expect(leaked(JSON.stringify(events)), 'step results').toEqual([]);
    expect(leaked(JSON.stringify(transcript)), 'transcript').toEqual([]);
    // Step observations carry what the network and console showed (the runner's HAR): in the events, scrubbed.
    expect(JSON.stringify(events)).toContain('/me?p=');
    expect(pictures.length, 'pictures were taken').toBeGreaterThan(0);
    for (const p of pictures) expect(leaked(p.toString('latin1')), 'screenshot').toEqual([]);
    expect(leaked(logged()), 'logs').toEqual([]);

    // The saved session: the session cookie is kept, and the entries that held a value are not.
    const kept = files(home);
    expect(kept.length).toBeGreaterThan(0);
    for (const f of kept) expect([f, leaked(readFileSync(f).toString('utf8'))]).toEqual([f, []]);
    const saved = readFileSync(kept.find((f) => f.includes('sessions'))!, 'utf8');
    expect(saved).toContain('session-1234');
    expect(saved).toContain('theme');
    expect(saved).not.toContain('"echo"');
    expect(saved).not.toContain('"last"');
  });

  // A lockout journey: a wrong password written in the journey, then the saved one by its name, on a visitor's job with no sign-in recipe, and the same steps in a live session.
  // The wrong one may show anywhere (it is in the journey); the saved one nowhere.
  it('in a journey that types a secret and a literal wrong password, and in a live session that does the same', async () => {
    const WRONG = `wrong-${randomBytes(4).toString('hex')}`;
    const mine = storeFor([SITE], { lockout_password: PASSWORD });
    // The page greets an e-mail address that is no secret here: only the password is looked for.
    const leaked = (text: string): string[] => secretForms(PASSWORD).filter((f) => text.includes(f));
    const steps = [
      { id: 's1', event: { kind: 'fill', payload: WRONG }, targetName: 'Password' },
      { id: 's2', event: { kind: 'fill', payload: '{{secret.lockout_password}}' }, targetName: 'Password' },
      { id: 's3', event: { kind: 'click' }, targetName: 'Sign in', checks: [{ kind: 'text', contains: 'Your password is' }] },
    ];
    const lockout = (): Job => {
      const j = journey() as Extract<Job, { kind: 'journey' }>;
      return { ...j, signIn: { how: 'visitor', role: 'anonymous' }, secrets: ['lockout_password'], work: { ...j.work, role: 'anonymous', steps } } as unknown as Job;
    };
    const events: JobEvent[] = [];
    const pictures: Buffer[] = [];
    const before = browsers.length;
    const execute = makeExecutor({ keyType: 'customer', version: '1', env: { HOME: home }, secrets: mine, createDriver, lookup: async () => [{ address: '93.184.216.34', family: 4 }], savedSessions: savedSessionsIn(join(home, '.config', 'hoike-runner', 'sessions')) });
    await execute(lockout(), {
      signal: new AbortController().signal, lost: false, emit: async (e: JobEvent) => { events.push(e); },
      keepPicture: async (p: { image: ScreenshotImage }) => { pictures.push(Buffer.from(p.image.bytes)); return { pictureId: `pic_${String(pictures.length)}`, sent: true }; },
    } as never);
    const end = events.find((e) => e.type === 'finished') as { status: string } | undefined;
    expect(end?.status, JSON.stringify(events.filter((e) => e.type !== 'step' || (e as { status: string }).status !== 'pass'))).toBe('passed');
    const typed = browsers.slice(before).flatMap((b) => b.typed).filter((e) => e.kind === 'fill').map((e) => e.payload);
    expect(typed).toEqual([WRONG, PASSWORD]);

    const service = new SessionService({ keyType: 'customer', env: {}, secrets: mine, engine: createStepEngine({ pollMs: 1, env: {}, actionTimeoutMs: 200 }), createDriver });
    services.push(service);
    await service.hold(sessionJob(SITE, (j) => { j.secrets = ['lockout_password']; }));
    const transcript = [
      await done(service, 'open'),
      await done(service, 'execute', { steps: [{ event: { kind: 'navigate', payload: '/sign-in' } }, ...steps] }),
      await done(service, 'observe', { extras: ['network', 'console', 'snapshot', 'text', 'elements', 'storage'] }),
    ];

    // The page echoed it, and the journey's own words are kept as written.
    expect(JSON.stringify(events)).toContain('[redacted]');
    expect(JSON.stringify(events)).toContain('{{secret.lockout_password}}');
    expect(JSON.stringify(transcript)).toContain('{{secret.lockout_password}}');
    expect(JSON.stringify(events)).toContain(WRONG);

    expect(leaked(JSON.stringify(events)), 'step results').toEqual([]);
    expect(leaked(JSON.stringify(transcript)), 'transcript').toEqual([]);
    expect(pictures.length, 'pictures were taken').toBeGreaterThan(0);
    for (const p of pictures) expect(leaked(p.toString('latin1')), 'screenshot').toEqual([]);
    expect(leaked(logged()), 'logs').toEqual([]);
    for (const f of files(home)) expect([f, leaked(readFileSync(f).toString('utf8'))]).toEqual([f, []]);
  });
});
