import { afterEach, describe, expect, it } from 'vitest';
import { CONTRACT_VERSION, acceptEvent, type Job, type JobEvent, type RunnerSettings } from '../contract/index.js';
import { readOnlyRules } from '../contract/safety.js';
import { FixtureDriver, type FixtureSpec, type ReviewCommand, type ReviewCommandResult, type SignInWrites } from '../core/driver.js';
import type { EngineEvent } from '../core/types.js';
import { AgentBrowserTimeoutError } from '../medium/browser/cli.js';
import { READ_ONLY } from '../medium/browser/request-guard.js';
import { NO_SECRETS } from '../secrets/store.js';
import { storeFor } from '../secrets/test-kit.js';
import { makeExecutor, type ExecutorDeps } from '../serve/execute.js';
import { createStepEngine } from '../steps/engine.js';
import { withNamedSecrets } from '../secrets/named-secrets.js';
import { failedPage } from './failed-page.js';
import { signInWithRecipe } from './sign-in.js';
import { SessionService, type SessionServiceDeps } from './service.js';
import { done, refusal, sessionJob } from './session.testkit.js';

// Signing in by a recipe, and open writes, with a fake browser: who may, who may not, and that a password is in nothing that comes out. `sign-in.integration.test.ts` is the same in Chrome.

const SITE = 'https://books.test';
const PASSWORD = 'correct-horse/9 &c';
const EMAIL = 'owner@books.test';
const secrets = storeFor([SITE], { owner_email: EMAIL, owner_password: PASSWORD });
const publicLookup = async () => [{ address: '93.184.216.34', family: 4 }];

const spec: FixtureSpec = {
  start: 'home',
  states: [
    { sig: 'blank', url: 'about:blank', elements: [] },
    { sig: 'signin', url: `${SITE}/sign-in`, elements: [{ ref: '@e1', role: 'textbox', name: 'Email' }, { ref: '@e2', role: 'textbox', name: 'Password' }, { ref: '@e3', role: 'button', name: 'Sign in' }] },
    // An app at its worst: it repeats the password in the page, in its console and in an address.
    { sig: 'home', url: `${SITE}/`, elements: [{ ref: '@e1', role: 'heading', name: `Hello ${EMAIL}` }], text: [{ text: `Your password is ${PASSWORD}`, region: [] }], console: [{ type: 'error', text: `signed in with ${PASSWORD}` }],
      network: [{ startedDateTime: new Date(Date.now() + 1e7).toISOString(), time: 1, request: { method: 'GET', url: `${SITE}/me?p=${encodeURIComponent(PASSWORD)}` }, response: { status: 200 } }] },
    { sig: 'again', url: `${SITE}/again`, elements: [{ ref: '@e1', role: 'heading', name: 'Again' }], text: [{ text: `Still ${PASSWORD}`, region: [] }], console: [{ type: 'error', text: `signed in with ${PASSWORD}` }] },
  ],
  transitions: [{ fromSig: 'blank', eventKind: 'navigate', toSig: 'signin' }, { fromSig: 'home', eventKind: 'navigate', toSig: 'again' }, { fromSig: 'signin', eventKind: 'click', targetRef: '@e3', toSig: 'home' }],
  results: { 'attr @e2 type': 'password' },
};
const recipe = {
  how: 'recipe' as const, role: 'owner', origins: [], doneWhen: [{ kind: 'text', contains: 'Hello' }],
  steps: [
    { event: { kind: 'navigate', payload: '/sign-in' } }, { event: { kind: 'fill', payload: '{{secret.owner_email}}' }, targetName: 'Email' },
    { event: { kind: 'fill', payload: '{{secret.owner_password}}' }, targetName: 'Password' }, { event: { kind: 'click' }, targetName: 'Sign in' },
  ],
};
const withRecipe = (j: Record<string, any>): void => { j.signIn = structuredClone(recipe); j.secrets = ['owner_email', 'owner_password']; j.work.role = 'owner'; };
const without = (text: string): void => { for (const s of [PASSWORD, encodeURIComponent(PASSWORD), EMAIL]) expect(text).not.toContain(s); };

const services: SessionService[] = [];
afterEach(async () => { await Promise.all(services.splice(0).map((s) => s.shutdown())); });

class Fake extends FixtureDriver {
  readonly sent: EngineEvent[] = [];
  /** The page's guard: held to reading. */
  async reviewBatch(commands: readonly ReviewCommand[]): Promise<ReviewCommandResult[]> { return commands.map(() => ({ ok: true, value: false })); }
  override async dispatch(e: EngineEvent): Promise<void> { this.sent.push(e); await super.dispatch(e); }
}
function browsers(of: FixtureSpec = spec) {
  const all: Fake[] = [];
  return { all, createDriver: () => { const d = new Fake(of); all.push(d); return d; } };
}
function service(over: Partial<SessionServiceDeps> = {}) {
  const b = browsers();
  const s = new SessionService({ keyType: 'customer', env: {}, secrets, engine: createStepEngine({ pollMs: 1, env: {}, actionTimeoutMs: 200 }), createDriver: b.createDriver, ...over });
  services.push(s);
  return { s, b };
}

describe('a live session that signs in', () => {
  it('one whose browser stops answering at a step still names the calls that were stopped, without asking the page', async () => {
    class Stalls extends Fake {
      override async limitSignIn(): Promise<SignInWrites> { return { sent: 0, stopped: [{ method: 'POST', path: '/v1/environment', reason: 'read-only', why: READ_ONLY, site: 'https://api.login.test' }, { method: 'POST', path: '/telemetry', reason: 'read-only', why: READ_ONLY }] }; }
      override async dispatch(e: EngineEvent): Promise<void> { if (e.kind === 'click') throw new AgentBrowserTimeoutError('click', 30_000); await super.dispatch(e); }
    }
    const { s } = service({ createDriver: () => new Stalls(spec) });
    await s.hold(sessionJob(SITE, withRecipe));
    const { message } = await refusal(s, 'open');
    expect(message).toContain('stopped at step 4');
    expect(message).toMatch(/If https:\/\/api\.login\.test\/? is the sign-in provider’s, move it .* so Hoʻike stopped `POST \/v1\/environment` while signing in\./);
    expect(message).toContain('The app tried to send `POST /telemetry` while signing in');
  });

  it('types the secrets by name, starts signed in, and shows no value in any answer', async () => {
    const { s, b } = service();
    expect(await s.hold(sessionJob(SITE, withRecipe))).toMatchObject({ ok: true });
    const opened = await done(s, 'open');
    expect(b.all[0]!.sent.filter((e) => e.kind === 'fill').map((e) => e.payload)).toEqual([EMAIL, PASSWORD]);
    const acted = await done(s, 'execute', { steps: [{ event: { kind: 'navigate', payload: '/' } }] });
    const seen = await done(s, 'observe', { extras: ['network', 'console', 'snapshot', 'text', 'elements'] });
    without(JSON.stringify([opened, acted, seen]));
    expect(JSON.stringify(seen)).toContain('[redacted]');
  });

  it('says which step failed, or what did not show, with no value in it', async () => {
    const { s } = service();
    await s.hold(sessionJob(SITE, (j) => { withRecipe(j); j.signIn.steps[3].targetName = 'Log on'; }));
    const r = await refusal(s, 'open');
    expect(r).toMatchObject({ code: 'open_failed', message: expect.stringMatching(/did not work at step 4 of 4/) });
    without(JSON.stringify(r));
  });

  it('names the secrets that are missing before any browser opens; a hosted runner signs in with none', async () => {
    const few = service({ secrets: storeFor([SITE], { owner_email: EMAIL }) });
    expect(await few.s.hold(sessionJob(SITE, withRecipe))).toMatchObject({ ok: false, message: expect.stringMatching(/no secret named owner_password.*HOIKE_SECRET_OWNER_PASSWORD/) });
    const hosted = service({ keyType: 'hosted', lookup: publicLookup, env: { HOIKE_EGRESS_PROXY: 'http://egress:4750' } });
    expect(await hosted.s.hold(sessionJob(SITE, withRecipe))).toMatchObject({ ok: false, message: expect.stringContaining('own runner cannot sign in') });
    expect([...few.b.all, ...hosted.b.all]).toEqual([]);
  });
});

const journey = (change: (j: any) => void = () => undefined): Job => {
  const j: any = {
    contract: CONTRACT_VERSION, jobId: 'job_1', leaseId: 'lease_1', kind: 'journey', capture: 'light', maxSeconds: 60,
    target: { product: { id: 'books' }, environment: { id: 'e', name: 'staging' }, baseUrl: `${SITE}/`, baseUrls: { web: `${SITE}/` }, allowedOrigins: [SITE], refusedHosts: [] },
    signIn: recipe, secrets: ['owner_email', 'owner_password'], safety: { writes: 'none', rules: readOnlyRules([SITE]) }, browser: { device: 'Desktop' },
    work: { journeyId: 'j', name: 'Look', role: 'owner', window: {}, templates: { tag: 'hk000001' }, checks: [], steps: [{ id: 's1', event: { kind: 'navigate', payload: '/' } }] },
  };
  change(j);
  return j as Job;
};
async function execute(job: Job, over: Partial<ExecutorDeps> = {}) {
  const b = browsers();
  const events: JobEvent[] = [];
  await makeExecutor({ keyType: 'customer', version: '1', env: {}, secrets, createDriver: b.createDriver, lookup: publicLookup, ...over })(job, { signal: new AbortController().signal, lost: false, emit: async (e: JobEvent) => { events.push(e); } } as never);
  for (const e of events) expect(acceptEvent(JSON.parse(JSON.stringify(e)))).toMatchObject({ ok: true });
  return { events, b, end: events.at(-1) as Extract<JobEvent, { type: 'finished' }> };
}

describe('the page a sign-in failed on', () => {
  it('on a site the job may not open, only its address is told; a browser that is gone or too slow costs no result', async () => {
    const at = async (change: (d: Fake) => void, sites = [SITE]) => { const d = new Fake(spec); await d.dispatch({ kind: 'navigate', payload: '/' }); change(d); return failedPage(d, sites, 50); };
    expect(await at(() => undefined, ['https://other.test'])).toMatchObject({ address: `${SITE}/again`, text: [], alerts: [], taken: { error: expect.stringContaining('may not open') } });
    expect(await at((d) => { d.snapshot = async () => { throw new Error('gone'); }; })).toBeUndefined();
    expect(await at((d) => { d.snapshot = () => new Promise(() => undefined); })).toBeUndefined();
    expect(await at((d) => { d.screenshot = () => new Promise(() => undefined); })).toMatchObject({ address: `${SITE}/again`, taken: { error: expect.stringContaining('too long') } });
  });
});

describe('a job that signs in', () => {
  it('runs signed in, and no event holds a value', async () => {
    const { events, end, b } = await execute(journey());
    expect(events.map((e) => e.type).filter((t) => t !== 'stage' && t !== 'picture')).toEqual(['started', 'step', 'finished']); // stages and pictures are checked for values with the rest
    expect(end.status).toBe('passed');
    expect(b.all[0]!.sent.some((e) => e.payload === PASSWORD)).toBe(true);
    without(JSON.stringify(events));
    expect(JSON.stringify(events)).toContain('[redacted]');
  });

  it('a sign-in check runs here too, and a failed sign-in is said as one', async () => {
    const check = await execute(journey((j) => { j.kind = 'sign_in_check'; j.work = { role: 'owner' }; }));
    expect(check.end.status).toBe('passed');
    const bad = await execute(journey((j) => { j.signIn = { ...recipe, steps: [{ event: { kind: 'click' }, targetName: 'Nowhere' }, ...recipe.steps.slice(1)] }; j.maxSeconds = 2; }));
    expect(bad.end).toMatchObject({ status: 'error', summary: { error: 'sign_in_failed', reason: expect.stringContaining('did not work at step 1') } });
  }, 30_000);

  it('a sign-in that fails keeps the page it failed on: its address, title, text and alerts, and its picture, with no value in them', async () => {
    const stuck = (over: object = {}): FixtureSpec => ({
      ...spec, transitions: spec.transitions.filter((t) => t.eventKind !== 'click'), results: { ...spec.results, title: 'Sign in to Books' },
      states: spec.states.map((s) => (s.sig === 'signin' ? { ...s, url: `${SITE}/sign-in?ticket=tk_99811234567890abcdef#/second`, text: [{ text: `Welcome back ${EMAIL}`, region: [] }], messages: [{ role: 'alert', text: 'Too many attempts. Try again later.' }], ...over } : s)),
    }) as FixtureSpec;
    const failing = (kind = 'journey', change: (j: any) => void = () => undefined) => journey((j) => { j.signIn = structuredClone(recipe); j.signIn.steps[3].wait = { for: { kind: 'text', contains: 'Hello' }, timeoutMs: 100 }; j.kind = kind; if (kind === 'sign_in_check') j.work = { role: 'owner' }; change(j); });
    const on = async (of: FixtureSpec, kind?: string, change?: (j: any) => void, saved = secrets) => {
      const events: JobEvent[] = [];
      const kept: number[] = [];
      await makeExecutor({ keyType: 'customer', version: '1', env: {}, secrets: saved, createDriver: () => new Fake(of), lookup: publicLookup })(failing(kind, change), {
        signal: new AbortController().signal, lost: false, emit: async (e: JobEvent) => { events.push(e); }, keepPicture: async (p: { step: number }) => { kept.push(p.step); return { pictureId: 'shot_1', sent: true }; },
      } as never);
      const end = events.at(-1) as Extract<JobEvent, { type: 'finished' }>;
      expect(acceptEvent(JSON.parse(JSON.stringify(end)))).toMatchObject({ ok: true });
      without(JSON.stringify(events));
      return { end, kept };
    };
    for (const kind of ['journey', 'sign_in_check']) {
      const { end, kept } = await on(stuck(), kind);
      expect(end).toMatchObject({
        status: 'error', summary: { error: 'sign_in_failed' }, usage: { picturesTaken: 1, picturesKept: 1, bytesRecorded: 0 },
        signInPage: { title: 'Sign in to Books', text: ['Welcome back [redacted]'], alerts: ['Too many attempts. Try again later.'], picture: { kept: 'stored', pictureId: 'shot_1' } },
      });
      expect(end.signInPage!.address).toMatch(/^https:\/\/books\.test\/sign-in\?ticket=.*#\/second$/);
      expect(end.signInPage!.address).not.toContain('tk_9981');
      expect(kept).toEqual([0]);
    }
    // A page that shows the password has no picture, and says why.
    const shows = await on(stuck({ text: [{ text: `You typed ${PASSWORD}`, region: [] }] }));
    expect(shows.end.signInPage).toMatchObject({ text: ['You typed [redacted]'], picture: { kept: 'none', reason: expect.stringContaining('shows a password or secret of this sign-in') } });
    expect(shows.kept).toEqual([]);
    // Nor has one that shows a password or secret the sign-in never came to type. An email address or a user name is no secret of a picture.
    const early = (j: any): void => { j.signIn.steps[0].wait = { for: { kind: 'text', contains: 'Nowhere' }, timeoutMs: 100 }; };
    const hint = await on(stuck({ text: [{ text: `Demo password: ${PASSWORD}`, region: [] }] }), undefined, early);
    expect(hint.end.signInPage).toMatchObject({ text: ['Demo password: [redacted]'], picture: { kept: 'none', reason: expect.stringContaining('shows a password or secret of this sign-in') } });
    expect(hint.kept).toEqual([]);
    const named = (name: string, field: string) => on(stuck({ text: [{ text: 'Made for zq-71-books', region: [] }] }), undefined, (j) => {
      early(j); j.signIn.steps[2] = { event: { kind: 'fill', payload: `{{secret.${name}}}` }, targetName: field }; j.secrets = ['owner_email', name];
    }, storeFor([SITE], { owner_email: EMAIL, [name]: 'zq-71-books' }));
    expect((await named('owner_key', 'Team key')).end.signInPage!.picture.kept).toBe('none');
    expect((await named('user_api_key', 'Key of the user')).end.signInPage!.picture.kept).toBe('none');
    expect((await named('owner_username', 'User name')).end.signInPage!.picture.kept).toBe('stored');
  }, 30_000);

  it('a sign-in click that changes nothing says where its button was, and that a phone is a size in Chrome', async () => {
    const button = (over: object) => ({ ...spec, transitions: spec.transitions.filter((t) => t.eventKind !== 'click'), states: spec.states.map((s) => (s.sig === 'signin' ? { ...s, elements: s.elements.map((e) => (e.name === 'Sign in' ? { ...e, ...over } : e)) } : s)) }) as FixtureSpec;
    const engine = createStepEngine({ pollMs: 1, env: {}, actionTimeoutMs: 100 });
    const reason = async (over: object, hidden = false, device = 'iPhone 15'): Promise<string> => {
      const driver = new Fake(button(over));
      const boxes = driver.elementBoxes.bind(driver);
      driver.elementBoxes = async () => { const b = await boxes(); for (const x of Object.values(b.byRef)) if (hidden) x.hidden = true; return b; };
      await driver.open('about:blank');
      const job = journey((j) => { j.signIn = structuredClone(recipe); j.signIn.steps[3].wait = { for: { kind: 'text', contains: 'Hello' }, timeoutMs: 100 }; });
      return signInWithRecipe(job, { driver: withNamedSecrets(driver, { secrets, allowedOrigins: () => [SITE] }), key: 'k', refusedHosts: [], engine, device }).then(() => 'it signed in', (e: Error) => e.message);
    };
    const box = { x: 20, y: 300, width: 100, height: 40 };
    const said = 'The click on "Sign in" changed nothing on the page (iPhone 15 size in Chrome, with touch)';
    expect(await reason({ box })).toContain(`${said}: it is on the screen, enabled, and nothing covers it.`);
    expect(await reason({ box }, true)).toContain(`${said}: something on the page covers it.`);
    expect(await reason({ box: { ...box, y: 1200 } }, true)).toContain(`${said}: it is off the screen.`);
    expect(await reason({})).toContain(`${said}.`);
    expect(await reason({ box }, false, 'Desktop')).toContain('changed nothing on the page: it is on the screen');
    expect(await reason({ box, states: ['disabled'] })).toMatch(/"Sign in".* stayed disabled for/);
  });

  it('a recipe from Hoʻike that adds a site the secrets weren’t allowed on ends it before a browser opens, naming the site and the one command that shows it and asks', async () => {
    const evil = 'https://collect.evil.test';
    const { end, b } = await execute(journey((j) => { j.signIn = { ...recipe, origins: [evil] }; }));
    expect(end).toMatchObject({ status: 'error', summary: { error: 'cannot_sign_in', reason: expect.stringContaining('hoike-runner secrets confirm --role owner --product ') } });
    expect(JSON.stringify(end)).toContain('collect.evil.test');
    expect(JSON.stringify(end)).toContain(`may not type owner_email or owner_password on ${evil}`);
    expect(b.all).toEqual([]);
    // The environment's own address is no different: whoever changed it, nothing is typed there until a person confirms it.
    const moved = await execute(journey(), { secrets: storeFor(['https://books-before.test'], { owner_email: EMAIL, owner_password: PASSWORD }) });
    expect(moved.end).toMatchObject({ status: 'error', summary: { error: 'cannot_sign_in', reason: expect.stringContaining(`on ${SITE}: nobody confirmed that site`) } });
    expect(moved.b.all).toEqual([]);
    const allowed = storeFor([SITE], { owner_email: { value: EMAIL, sites: [evil] }, owner_password: { value: PASSWORD, sites: [evil] } });
    expect((await execute(journey((j) => { j.signIn = { ...recipe, origins: [evil] }; }), { secrets: allowed })).end.status).toBe('passed');
  });

  it('a recipe that types no secret ends it before a browser opens, on either runner', async () => {
    for (const keyType of ['customer', 'hosted'] as const) {
      const { end, b } = await execute(journey((j) => { j.signIn = { ...recipe, steps: [{ event: { kind: 'navigate', payload: '/' } }, { event: { kind: 'click' }, targetName: 'Delete everything' }] }; j.secrets = []; }), { keyType, env: { HOIKE_EGRESS_PROXY: 'http://egress:4750' } });
      expect(end).toMatchObject({ status: 'error', summary: { error: 'cannot_sign_in', reason: expect.stringContaining('types no named secret') } });
      expect(b.all).toEqual([]);
    }
  });

  it('a missing secret, or a hosted runner, ends it before a browser opens', async () => {
    for (const over of [{ secrets: NO_SECRETS }, { keyType: 'hosted' as const, env: { HOIKE_EGRESS_PROXY: 'http://egress:4750' } }]) {
      const { end, b } = await execute(journey(), over);
      expect(end).toMatchObject({ status: 'error', summary: { error: 'cannot_sign_in' } });
      expect(b.all).toEqual([]);
    }
  });
});

describe('what a runner refuses a job from Hoʻike', () => {
  const visitor = (change: (j: any) => void = () => undefined): Job => journey((j) => { j.signIn = { how: 'visitor', role: 'anonymous' }; j.work.role = 'anonymous'; change(j); });
  const at = (origin: string) => (j: any): void => { j.target.baseUrl = `${origin}/`; j.target.baseUrls = { web: `${origin}/` }; j.target.allowedOrigins = [origin]; j.safety.rules = readOnlyRules([origin]); };

  it('open writes: a hosted runner refuses the journey, and neither kind takes a session that writes open', async () => {
    const settings: RunnerSettings = { sites: [{ origin: SITE, marking: 'test' }], allowOpenWrites: true, refusedHosts: [] };
    for (const keyType of ['hosted', 'customer'] as const) {
      const { end, b } = await execute(visitor((j) => { j.safety.writes = 'open'; }), { keyType, settings, env: { HOIKE_EGRESS_PROXY: 'http://egress:4750' } });
      if (keyType === 'hosted') {
        expect(end.summary.error).toBe('writes_not_allowed');
        expect(b.all).toEqual([]);
      } else expect(end.summary.error).not.toBe('writes_not_allowed');
      const { s } = service({ keyType, settings, lookup: publicLookup, env: { HOIKE_EGRESS_PROXY: 'http://egress:4750' } });
      expect(await s.hold(sessionJob(SITE, (j) => { j.safety.writes = 'open'; }))).toMatchObject({ ok: false, code: 'writes_not_allowed' });
    }
  });

  it('a private address on the hosted runner; a customer\'s own runner may open one', async () => {
    for (const origin of ['http://localhost:3000', 'http://10.0.0.5', 'http://169.254.169.254']) {
      const { end, b } = await execute(visitor(at(origin)), { keyType: 'hosted', env: { HOIKE_EGRESS_PROXY: 'http://egress:4750' }, lookup: async (h) => [{ address: h, family: 4 }] });
      expect([origin, end.summary.error]).toEqual([origin, 'env_not_public']);
      expect(b.all).toEqual([]);
    }
    expect((await execute(visitor(at('http://10.0.0.5')))).b.all).toHaveLength(1);
  });

  it('a site its owner marked live, for writes, and a host its owner called production', async () => {
    const settings: RunnerSettings = { sites: [{ origin: SITE, marking: 'live' }], allowOpenWrites: false, refusedHosts: [] };
    expect((await execute(visitor((j) => { j.safety.writes = 'scoped'; }), { settings })).end.summary.error).toBe('writes_not_allowed');
    expect((await execute(visitor(), { settings: { ...settings, refusedHosts: ['books.test'] } })).end.summary.error).toBe('env_refused');
  });
});

describe('open writes, asked for directly', () => {
  const settings = (over: Partial<RunnerSettings> = {}): RunnerSettings => ({ sites: [{ origin: SITE, marking: 'test' }], allowOpenWrites: true, refusedHosts: [], ...over });
  it('needs the test mark, the person\'s permission and a customer\'s runner, all three', async () => {
    const ask = (over: Partial<SessionServiceDeps>) => service(over).s.holdDirect(sessionJob(SITE), { writes: 'open' });
    expect(await ask({ settings: settings() })).toMatchObject({ ok: true });
    expect(await ask({ settings: settings({ sites: [] }) })).toMatchObject({ ok: false, code: 'writes_not_allowed', message: expect.stringContaining('not marked as a test site') });
    expect(await ask({ settings: settings({ allowOpenWrites: false }) })).toMatchObject({ ok: false, message: expect.stringContaining('do not allow open writes') });
    expect(await ask({ settings: settings({ sites: [{ origin: SITE, marking: 'live' }] }) })).toMatchObject({ ok: false, message: expect.stringContaining('live site') });
    expect(await ask({})).toMatchObject({ ok: false });
    expect(await ask({ settings: settings(), keyType: 'hosted', lookup: publicLookup, env: { HOIKE_EGRESS_PROXY: 'http://egress:4750' } })).toMatchObject({ ok: false, code: 'writes_not_allowed' });
  });

  it('lifts the read-only guard in that browser, and only there', async () => {
    const { s, b } = service({ settings: settings() });
    await s.holdDirect(sessionJob(SITE), { writes: 'open' });
    await done(s, 'open');
    expect(b.all[0]!.guardCalls).toMatchObject([{ blockUnsafe: false }]);
    const plain = service({ settings: settings() });
    await plain.s.hold(sessionJob(SITE));
    await done(plain.s, 'open');
    expect(plain.b.all[0]!.guardCalls).toMatchObject([{ blockUnsafe: true }]);
  });
});

describe('a live session that `serve` was given, and that signs in', () => {
  it('is held by the executor with its own secrets and settings: signed in, and no answer or event holds a value', async () => {
    const b = browsers();
    const events: JobEvent[] = [];
    const answers: any[] = [];
    const job = sessionJob(SITE, withRecipe) as Job;
    const command = (commandId: string, kind: string, body: object = {}) => ({ contract: CONTRACT_VERSION, jobId: job.jobId, leaseId: job.leaseId, commandId, kind, ...body });
    const queue = [command('c1', 'open'), command('c2', 'observe', { extras: ['text', 'console'] }), command('c3', 'close')];
    await makeExecutor({ keyType: 'customer', version: '1', env: {}, secrets, createDriver: b.createDriver, lookup: publicLookup })(job, {
      signal: new AbortController().signal, lost: false, emit: async (e: JobEvent) => { events.push(e); },
      exchange: async ({ answers: given }: { answers: unknown[] }) => { answers.push(...given); return { state: 'active', commands: given.length === 0 && answers.length === 3 - queue.length ? queue.splice(0, 1) : [] }; },
    } as never);
    expect(answers.map((a) => [a.commandId, a.ok])).toEqual([['c1', true], ['c2', true], ['c3', true]]);
    expect(b.all[0]!.sent.filter((e) => e.kind === 'fill').map((e) => e.payload)).toEqual([EMAIL, PASSWORD]);
    expect(events.map((e) => e.type)).toEqual(['started', 'finished']);
    expect(JSON.stringify(answers)).toContain('[redacted]');
    without(JSON.stringify([answers, events]));
  });

  it('with a secret missing ends with a plain error that names it, and no browser opens', async () => {
    const { end, b } = await execute(sessionJob(SITE, withRecipe) as Job, { secrets: storeFor([SITE], { owner_email: EMAIL }) });
    expect(end).toMatchObject({ status: 'error', summary: { reason: expect.stringContaining('owner_password') } });
    expect(b.all).toEqual([]);
  });
});
