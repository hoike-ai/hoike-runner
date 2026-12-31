import { randomBytes, randomInt } from 'node:crypto';
import { chmodSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { BOT_CHECK_STOPPED, CONTRACT_VERSION, TEST_ACCOUNT_STORE, TEST_ACCOUNT_VALUES, inboxRequestSchema, readOnlyRules, secretForms, type FinishedEvent, type Job, type JobEvent } from '../contract/index.js';
import { createAgentBrowserDriver } from '../medium/browser/agent-browser-driver.js';
import { AB_BIN, closeBrowser, privateAgentBrowserEnv } from '../medium/browser/real-chrome.testkit.js';
import { liveSecrets } from '../secrets/live.js';
import { savedSessionsIn } from '../secrets/saved-sessions.js';
import type { SessionDriverFactory } from '../session/browser.js';
import { RunnerClient } from './client.js';
import { makeExecutor } from './execute.js';
import { serve } from './serve.js';

// Opt-in: test accounts made by journeys, as whole jobs: a real agent-browser and Chrome on an app where people sign up with an address, a password and a mailed code or link, and a
// Hoʻike whose inbox is a stand-in. At the end everything that came out is searched for the password, the codes and the links.
//   HOIKE_AB_BIN=<agent-browser 0.45.1> npx vitest run src/serve/making.integration.test.ts

const KEY = 'hoike_rnk_0123456789abcdefghij';
const OLD = { email: 'old-admin@books.test', password: 'the Old one 1!' };
const OWNER = { email: 'owner@books.test', password: 'the Owner one 2!' };
const esc = (s: string): string => s.replace(/[&<>"]/g, (c) => `&#${String(c.charCodeAt(0))};`);

interface Mail { to: string; at: number; code?: string; link?: string; usedBy?: string }
interface User { password: string; verified: boolean; admin: boolean; code?: string; ticket?: string }

/** The app. Careless: once someone is signed in, the page repeats their password. */
async function booksApp() {
  const users = new Map<string, User>([[OLD.email, { password: OLD.password, verified: true, admin: true }], [OWNER.email, { password: OWNER.password, verified: true, admin: true }]]);
  const mails: Mail[] = [];
  const secrets: string[] = []; // every code and ticket it ever sent
  const sessions = new Map<string, string>();
  const hits: string[] = [];
  const set = { check: 'none' as 'none' | 'passes' | 'blocks', linkHost: undefined as string | undefined, signInCode: false, invite: undefined as 'path' | 'query' | undefined };
  const mail = (to: string): void => {
    const u = users.get(to)!;
    u.code = String(randomInt(100_000, 1_000_000));
    u.ticket = `tk_${randomBytes(12).toString('hex')}`;
    secrets.push(u.code, u.ticket);
    mails.push({ to, at: Date.now(), code: u.code, link: `${set.linkHost ?? origin}${set.invite === 'path' ? `/invite/${u.ticket}` : `/${set.invite === 'query' ? 'invite' : 'confirm'}?ticket=${u.ticket}`}` });
  };
  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://x');
    hits.push(`${req.method ?? ''} ${url.pathname}`);
    const cookie = /sid=(\w+)/.exec(req.headers.cookie ?? '')?.[1];
    const who = cookie === undefined ? undefined : sessions.get(cookie);
    const page = (body: string): void => { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(`<!doctype html><title>Books</title><main>${body}</main>`); };
    const go = (location: string, email?: string): void => {
      const sid = randomBytes(12).toString('hex');
      if (email !== undefined) sessions.set(sid, email);
      res.writeHead(303, { location, ...(email !== undefined ? { 'set-cookie': `sid=${sid}; HttpOnly; Path=/` } : {}) }).end();
    };
    const form = (action: string, fields: string, button: string): string => `<form method="post" action="${action}">${fields}<button>${button}</button></form>`;
    const hidden = (email: string): string => `<input type="hidden" name="email" value="${esc(email)}">`;
    const codePage = (email: string, action: string): void => page(`<h1>Enter the code we sent</h1>${form(action, `${hidden(email)}<label>Code <input name="code" autocomplete="one-time-code"></label>`, 'Continue')}${form('/again', hidden(email), 'Send a new code')}`);
    if (req.method === 'POST') {
      let body = '';
      req.on('data', (d: Buffer) => { body += d.toString(); }).on('end', () => {
        const f = new URLSearchParams(body);
        const email = f.get('email') ?? '';
        const u = users.get(email);
        if (url.pathname === '/sign-up') {
          if (set.check === 'blocks') return go('/sign-up?check=1');
          users.set(email, { password: f.get('password') ?? '', verified: false, admin: false });
          mail(email);
          return go(`/code?email=${encodeURIComponent(email)}`);
        }
        if (url.pathname === '/accept') { const found = [...users].find(([, x]) => x.ticket !== undefined && x.ticket === f.get('ticket')); if (found === undefined) return go('/sign-in?wrong=1'); found[1].verified = true; return go('/', found[0]); }
        if (url.pathname === '/again') { mail(email); return go(`/code?email=${encodeURIComponent(email)}`); }
        if (url.pathname === '/code') { if (u === undefined || u.code === undefined || f.get('code') !== u.code) return go('/sign-in?wrong=1'); delete u.code; u.verified = true; return go('/', email); }
        if (url.pathname === '/session') {
          if (set.check === 'blocks' || u === undefined || u.password !== f.get('password')) return go('/sign-in?wrong=1');
          if (!set.signInCode || email === OWNER.email) return go('/', email);
          mail(email);
          return go(`/code?email=${encodeURIComponent(email)}`);
        }
        if (url.pathname === '/admin' && who === OWNER.email && u !== undefined) { u.admin = true; return go('/people?done=1'); }
        return go('/');
      });
      return;
    }
    const widget = set.check === 'none' ? '' : '<div style="width:300px;height:60px">Verify you are human</div>';
    if (url.pathname === '/sign-up') return page(`<h1>Sign up</h1>${form('/sign-up', '<label>Email <input name="email"></label><label>Password <input name="password" type="password"></label>', 'Create account')}${widget}`);
    if (url.pathname === '/sign-in') return page(`<h1>Sign in</h1>${form('/session', '<label>Email <input name="email"></label><label>Password <input name="password" type="password"></label>', 'Sign in')}${widget}`);
    // It keeps the mail's own address.
    if (url.pathname.startsWith('/invite')) return page(`<h1>You are invited</h1>${form('/accept', `<input type="hidden" name="ticket" value="${esc(url.searchParams.get('ticket') ?? url.pathname.slice('/invite/'.length))}">`, 'Accept')}`);
    if (url.pathname === '/code') return codePage(url.searchParams.get('email') ?? '', '/code');
    if (url.pathname === '/confirm') {
      const found = [...users].find(([, u]) => u.ticket !== undefined && u.ticket === url.searchParams.get('ticket'));
      if (found === undefined) return go('/sign-in?wrong=1');
      found[1].verified = true;
      return go('/', found[0]);
    }
    if (who === undefined) return go('/sign-in');
    const u = users.get(who)!;
    if (url.pathname === '/people') return page(`<h1>People</h1>${url.searchParams.has('done') ? '<p>Role given</p>' : ''}${form('/admin', '<label>Email <input name="email"></label>', 'Make admin')}`);
    page(`<h1>Welcome ${esc(who)}</h1><p>${u.admin ? 'Admin area' : 'Reader area'}</p><p>Your password is ${esc(u.password)}</p>`);
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const origin = `http://localhost:${String((server.address() as AddressInfo).port)}`;
  return { origin, users, mails, secrets, hits, set, close: async () => { server.closeAllConnections(); await new Promise<void>((r) => server.close(() => r())); } };
}

/** Hoʻike, as far as a runner sees it: it hands out one job at a time, takes its events, and answers its inbox by the lease alone. */
async function hoike(mails: Mail[]) {
  let job: Job | undefined;
  let claimedAt = 0;
  const events: JobEvent[] = [];
  const bodies: string[] = []; // all it was ever sent
  /** The pictures it was sent, by the job and step they are of. */
  const pictures = new Map<string, Buffer>();
  const set = { leaseLost: false };
  const server = http.createServer((req, res) => {
    const parts: Buffer[] = [];
    req.on('data', (d: Buffer) => { parts.push(d); }).on('end', () => {
      if (req.method === 'PUT') { pictures.set((req.url ?? '').slice(1), Buffer.concat(parts)); res.writeHead(200).end(); return; }
      const text = Buffer.concat(parts).toString('utf8');
      bodies.push(text);
      const body = JSON.parse(text) as { jobs?: Array<{ jobId: string; leaseId: string }>; events?: JobEvent[] };
      const say = (json: unknown, status = 200): void => { res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(json)); };
      const path = (req.url ?? '').split('/').at(-1);
      if (path === 'claim') { claimedAt = Date.now(); return say(job !== undefined ? { status: 'job', job, heartbeatSeconds: 15, leaseExpiresAt: Date.now() + 60_000 } : { status: 'none' }); }
      if (path === 'heartbeat') return say({ jobs: (body.jobs ?? []).map((j) => ({ ...j, state: 'active' })) });
      if (path === 'events') { events.push(...(body.events ?? [])); return say({ accepted: (body.events ?? []).length, repeated: 0, state: 'active' }); }
      if (path === 'uploads') {
        const { files, jobId } = JSON.parse(text) as { files: Array<{ ref: string; step: number }>; jobId: string };
        return say({ uploads: files.map((f) => ({ ref: f.ref, have: false, method: 'PUT', pictureId: `${jobId}-${String(f.step)}`, url: `http://${req.headers.host ?? ''}/${jobId}-${String(f.step)}`, headers: {}, expiresAt: Date.now() + 60_000 })) });
      }
      if (path !== 'inbox') return say({ error: 'not_found' }, 404);
      const q = inboxRequestSchema.parse(body);
      if (set.leaseLost || job === undefined || q.leaseId !== job.leaseId) return say({ state: 'lost' });
      // The address is the job's own account's, whoever asks; only mail newer than the job; one mail answers one question.
      const to = inboxOf(job);
      const mail = mails.filter((m) => m.to === to && m.at >= claimedAt && (m.usedBy === undefined || m.usedBy === q.ask)).at(-1);
      if (mail === undefined) return say({ state: 'waiting' });
      mail.usedBy = q.ask;
      say({ state: 'found', value: q.want === 'code' ? mail.code : mail.link });
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return {
    url: `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`, events, bodies, pictures, set, give: (j: Job): void => { job = j; events.length = 0; },
    close: async () => { server.closeAllConnections(); await new Promise<void>((r) => server.close(() => r())); },
  };
}
const inboxes = new Map<string, string>(); // an ordinary job of a role: its made account's address
const inboxOf = (job: Job): string | undefined => job.making?.email.address ?? inboxes.get(job.signIn.role);

describe.skipIf(!AB_BIN)('a test account made by journeys, in a real browser', () => {
  const priv = privateAgentBrowserEnv();
  const browsers: Array<{ session: string; driver: ReturnType<typeof createAgentBrowserDriver> }> = [];
  const said: string[] = [];
  const createDriver: SessionDriverFactory = (session, o) => {
    said.push(JSON.stringify(o.env)); // what the browser's processes are given
    const driver = createAgentBrowserDriver(session, { binary: AB_BIN!, ...o });
    browsers.push({ session, driver });
    return driver;
  };
  const spies = [vi.spyOn(process.stderr, 'write'), vi.spyOn(process.stdout, 'write'), ...(['log', 'info', 'warn', 'error'] as const).map((k) => vi.spyOn(console, k))];
  let app: Awaited<ReturnType<typeof booksApp>>;
  let cloud: Awaited<ReturnType<typeof hoike>>;
  let dir: string;
  let file: string;
  let env: NodeJS.ProcessEnv;
  let n = 0;

  beforeAll(async () => { app = await booksApp(); cloud = await hoike(app.mails); });
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'hoike-making-'));
    file = join(dir, 'secrets.json');
    writeFileSync(file, JSON.stringify({
      'admin_email@env_1': { value: OLD.email, origins: [app.origin] }, 'admin_password@env_1': { value: OLD.password, origins: [app.origin] },
      owner_email: { value: OWNER.email, origins: [app.origin] }, owner_password: { value: OWNER.password, origins: [app.origin] },
    }), { mode: 0o600 });
    env = { ...priv.env, HOME: dir, HOIKE_SECRETS_FILE: file };
    app.hits.length = 0;
    Object.assign(app.set, { check: 'none', linkHost: undefined, signInCode: false, invite: undefined });
    cloud.set.leaseLost = false;
  });
  afterEach(async () => {
    for (const b of browsers.splice(0)) await closeBrowser(b.driver, { session: b.session, dir: priv.dir });
    chmodSync(dir, 0o700);
    rmSync(dir, { recursive: true, force: true });
  }, 60_000);
  afterAll(async () => { await app.close(); await cloud.close(); priv.cleanup(); });

  /** One job, taken by a runner that is started for it: nothing is carried from one stage to the next but what is on the disk. */
  const work = async (job: Job): Promise<FinishedEvent | undefined> => {
    cloud.give(job);
    const log = (l: string): void => { said.push(l); };
    await serve({
      client: new RunnerClient({ baseUrl: cloud.url, key: KEY }), config: { concurrency: 1 }, version: '1.0.0', kinds: [job.kind], signal: new AbortController().signal, stopAfterJobs: 1, log, mailTotalMs: 6_000,
      execute: makeExecutor({ keyType: 'customer', version: '1.0.0', env, createDriver, secrets: liveSecrets(env, log), savedSessions: savedSessionsIn(join(dir, 'sessions')), log }),
    });
    return cloud.events.find((e): e is FinishedEvent => e.type === 'finished');
  };
  const fill = (payload: string, targetName: string) => ({ event: { kind: 'fill', payload }, targetName });
  const click = (targetName: string) => ({ event: { kind: 'click' }, targetName, locator: { role: 'button' } });
  const go = (payload: string) => ({ event: { kind: 'navigate', payload } });
  const signIn = (role: string, more: object[] = [], text = 'Welcome') => ({ how: 'recipe', role, origins: [], doneWhen: [{ kind: 'text', contains: text }], steps: [go('/sign-in'), fill(`{{secret.${role}_email}}`, 'Email'), fill(`{{secret.${role}_password}}`, 'Password'), click('Sign in'), ...more] });
  const jobOf = (over: object): Job => ({
    contract: CONTRACT_VERSION, jobId: `job_${String(++n)}`, leaseId: `lease_${String(n)}`, capture: 'full', maxSeconds: 100, secrets: ['admin_email', 'admin_password', 'owner_email', 'owner_password'],
    target: { product: { id: 'books' }, environment: { id: 'env_1', name: 'Staging' }, baseUrl: `${app.origin}/`, baseUrls: { web: `${app.origin}/` }, allowedOrigins: [app.origin], refusedHosts: [], accepted: { sites: [app.origin], production: [] } },
    safety: { writes: 'open', rules: readOnlyRules([app.origin]) }, browser: { device: 'Desktop' }, ...over,
  }) as unknown as Job;
  const journey = (role: string, steps: object[]) => ({ kind: 'journey', work: { journeyId: 'j', name: 'j', role, window: {}, templates: { tag: 'hk000001' }, checks: [], steps } });
  const making = (id: string, stage: string) => ({ making: { id, stage, role: 'admin', email: { secret: 'admin_email', address: `${id}@inbox.test` }, password: { secret: 'admin_password' } } });
  const FORM = [go('/sign-up'), fill('{{secret.admin_email}}', 'Email'), fill('{{secret.admin_password}}', 'Password'), click('Create account')];
  const signUp = (id: string, then: object[]): Job => jobOf({ ...making(id, 'sign_up'), signIn: { how: 'visitor', role: 'anonymous' }, ...journey('anonymous', [...FORM, ...then]) });
  const giveRole = (id: string): Job => jobOf({ ...making(id, 'give_role'), signIn: signIn('owner'), ...journey('owner', [go('/people'), fill('{{secret.admin_email}}', 'Email'), { ...click('Make admin'), checks: [{ kind: 'text', contains: 'Role given' }] }]) });
  const check = (id: string, more: object[] = [], text = 'Admin area'): Job => jobOf({ ...making(id, 'check'), kind: 'sign_in_check', safety: { writes: 'none', rules: readOnlyRules([app.origin]) }, signIn: signIn('admin', more, text), work: { role: 'admin' } });

  const kept = (): Record<string, { value: string }> => JSON.parse(readFileSync(file, 'utf8')) as Record<string, { value: string }>;
  const pending = (id: string): string | undefined => kept()[`admin_password@env_1~${id}`]?.value;
  const current = (): string | undefined => kept()['admin_password@env_1']?.value;
  const filesIn = (d: string): string[] => readdirSync(d).flatMap((f) => { const p = join(d, f); return statSync(p).isDirectory() ? filesIn(p) : [p]; });
  /** Whatever of `values` is in an event, a request to Hoʻike, a log, the browser's environment, or a file other than the secrets file. */
  const leaks = (values: string[]): string[] => {
    expect(cloud.bodies.join('\n')).toContain('[redacted]'); // the app does say them
    const all = [...cloud.bodies, ...said, ...spies.flatMap((s) => s.mock.calls.map((c) => c.map(String).join(' '))), ...filesIn(dir).filter((f) => f !== file).map((f) => readFileSync(f, 'latin1'))].join('\n');
    return values.flatMap(secretForms).filter((f) => all.includes(f));
  };
  const why = (e: FinishedEvent | undefined): string => JSON.stringify([e, cloud.events.filter((x) => x.type === 'step').map((x) => (x as { reason?: string }).reason)]);

  it('signs up with a mailed code and a second one after a resend, past a check that lets it through; gets its role; signs in with a mailed code; and only then is the role’s account', async () => {
    app.set.check = 'passes';
    app.set.signInCode = true;
    app.mails.push({ to: 'acc_1@inbox.test', at: Date.now() - 60_000, code: '000000', link: `${app.origin}/confirm?ticket=old` }); // an old mail is never used
    const up = await work(signUp('acc_1', [fill('{{inbox.code}}', 'Code'), click('Send a new code'), fill('{{inbox.code}}', 'Code'), { ...click('Continue'), checks: [{ kind: 'text', contains: 'Reader area' }] }]));
    expect(up?.status, why(up)).toBe('passed');
    const password = pending('acc_1')!;
    expect(app.users.get('acc_1@inbox.test')).toMatchObject({ password, verified: true });
    expect(app.mails.filter((m) => m.usedBy !== undefined)).toHaveLength(2);
    expect(current()).toBe(OLD.password);
    // Pictures did arrive. Two different codes in a plain field make one and the same picture: what is typed there isn't in it. The page that repeats the password has none.
    const picture = (step: number): Buffer | undefined => cloud.pictures.get(`job_${String(n)}-${String(step)}`);
    expect([picture(2) !== undefined, picture(4)?.equals(picture(6)!), picture(7)]).toEqual([true, true, undefined]);
    expect(cloud.bodies.some((b) => b.includes('the page shows a secret that was typed'))).toBe(true);

    const given = await work(giveRole('acc_1'));
    expect(given?.status, why(given)).toBe('passed');
    expect([app.users.get('acc_1@inbox.test')?.admin, current()]).toEqual([true, OLD.password]);

    const code = [fill('{{inbox.code}}', 'Code'), click('Continue')];
    const checked = await work(check('acc_1', code));
    expect(checked?.status, why(checked)).toBe('passed');
    // The one before is kept beside it until Hoʻike says that the new account is made.
    expect([current(), pending('acc_1')]).toEqual([password, OLD.password]);

    // From here on every job of the role signs in as the new account.
    inboxes.set('admin', 'acc_1@inbox.test');
    const after = await work(jobOf({ signIn: signIn('admin', code), ...journey('admin', [{ ...go('/?again=1'), checks: [{ kind: 'text', contains: 'Admin area' }] }]) }));
    expect(after?.status, why(after)).toBe('passed');
    expect(leaks([password, ...app.secrets])).toEqual([]);
    expect(cloud.bodies.some((b) => b.includes('"want"') && b.includes('@inbox.test'))).toBe(false); // the inbox is never asked for by address
  }, 240_000);

  it('opens the mail’s link on the app, and stops at one that leads elsewhere, naming that host', async () => {
    const up = await work(signUp('acc_2', [{ ...go('{{inbox.link:/confirm}}'), checks: [{ kind: 'text', contains: 'Reader area' }] }]));
    expect(up?.status, why(up)).toBe('passed');
    expect(app.users.get('acc_2@inbox.test')?.verified).toBe(true);
    app.set.linkHost = 'http://elsewhere.test';
    const away = await work(signUp('acc_3', [go('{{inbox.link}}')]));
    expect(away?.status).toBe('failed');
    expect(why(away)).toContain('the link in the mail leads to elsewhere.test, which is not one of this environment’s addresses');
    expect(app.users.get('acc_3@inbox.test')?.verified).toBe(false);
    expect(leaks([pending('acc_2')!, pending('acc_3')!, ...app.secrets])).toEqual([]);
  }, 150_000);

  it.each(['path', 'query'] as const)('goes on, on a page that keeps the link’s own address, with the ticket in its %s, and says the ticket nowhere', async (invite) => {
    app.set.invite = invite;
    const id = `acc_invite_${invite}`;
    const up = await work(signUp(id, [{ ...go('{{inbox.link:/invite}}'), checks: [{ kind: 'text', contains: 'You are invited' }] }, { ...click('Accept'), checks: [{ kind: 'text', contains: 'Reader area' }] }]));
    expect(up?.status, why(up)).toBe('passed');
    expect(leaks([pending(id)!, ...app.secrets])).toEqual([]);
  }, 150_000);

  it('a lease that ends in the middle of the sign-up stops the job there; the account’s password is still kept, and the making goes on with it', async () => {
    cloud.set.leaseLost = true;
    expect(await work(signUp('acc_4', [fill('{{inbox.code}}', 'Code'), click('Continue')]))).toBeUndefined();
    expect(app.users.get('acc_4@inbox.test')).toMatchObject({ password: pending('acc_4'), verified: false });
    expect(current()).toBe(OLD.password);
    const failed = await work(check('acc_4')); // it isn't an admin yet: the check fails, and nothing is taken into use
    expect(failed?.status).not.toBe('passed');
    expect(current()).toBe(OLD.password);
    const password = pending('acc_4');
    const checked = await work(check('acc_4', [], 'Reader area'));
    expect(checked?.status, why(checked)).toBe('passed');
    expect(current()).toBe(password);
    expect(leaks([password!, ...app.secrets])).toEqual([]);
  }, 180_000);

  it('a bot check that lets nobody through is named; a store that can’t be written, or has no such account, stops the job before a browser opens', async () => {
    app.set.check = 'blocks';
    const stopped = await work(signUp('acc_5', [fill('{{inbox.code}}', 'Code')]));
    expect(stopped).toMatchObject({ status: 'failed', summary: { error: BOT_CHECK_STOPPED, reason: expect.stringContaining('Turn off the bot check for sign-up on Staging, or use its test keys.') } });
    app.set.check = 'none';
    expect((await work(signUp('acc_7', [fill('{{inbox.code}}', 'Code'), click('Continue')])))?.status).toBe('passed');
    app.set.check = 'blocks';
    expect(await work(giveRole('acc_7'))).toMatchObject({ summary: { error: BOT_CHECK_STOPPED, reason: expect.stringContaining('The sign-in could not go on, and the page shows a bot check. Turn off the bot check for sign-in on Staging') } });
    app.set.check = 'none';
    app.hits.length = 0;
    const opened = browsers.length;
    expect(await work(check('acc_9'))).toMatchObject({ summary: { error: TEST_ACCOUNT_VALUES } });
    chmodSync(dir, 0o500);
    expect(await work(signUp('acc_6', []))).toMatchObject({ summary: { error: TEST_ACCOUNT_STORE, reason: expect.stringContaining('Nobody signed up') } });
    expect([browsers.length, app.hits, app.users.has('acc_6@inbox.test')]).toEqual([opened, [], false]);
  }, 180_000);
});
