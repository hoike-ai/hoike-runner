import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { CONTRACT_VERSION, type Job, type JobEvent } from '../contract/index.js';
import { readOnlyRules, secretForms } from '../contract/safety.js';
import { createLocalServer } from '../local/server.js';
import { createAgentBrowserDriver } from '../medium/browser/agent-browser-driver.js';
import { AB_BIN, closeBrowser, privateAgentBrowserEnv } from '../medium/browser/real-chrome.testkit.js';
import { savedSessionsIn } from '../secrets/saved-sessions.js';
import { storeFor } from '../secrets/test-kit.js';
import { makeExecutor } from '../serve/execute.js';
import type { SessionDriverFactory } from './browser.js';

// Opt-in: an app with a real sign-in form (a POST to the app itself, then a cookie), a real agent-browser and Chrome, and a search for the password in everything that comes out.
//   HOIKE_AB_BIN=/path/to/agent-browser pnpm vitest run src/session/sign-in.integration.test.ts

const EMAIL = 'owner@books.test';
const PASSWORD = 'corréct "horse" & /9';

/** The app. Signed in, it repeats the password everywhere a careless app might: in the page, the console, an address, storage. */
async function signInApp() {
  const hits: string[] = [];
  const tried: string[] = [];
  const server = http.createServer((req, res) => {
    const path = new URL(req.url ?? '/', 'http://x').pathname;
    hits.push(`${req.method ?? ''} ${path}`);
    const page = (body: string): void => { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(`<!doctype html><title>Books</title><main>${body}</main>`); };
    const signedIn = (req.headers.cookie ?? '').includes('sid=1');
    if (req.method === 'POST' && path === '/session') {
      let body = '';
      req.on('data', (d: Buffer) => { body += d.toString(); }).on('end', () => {
        const f = new URLSearchParams(body);
        tried.push(`${f.get('email') ?? ''}|${f.get('password') ?? ''}`);
        const ok = f.get('email') === EMAIL && f.get('password') === PASSWORD;
        res.writeHead(303, ok ? { location: '/', 'set-cookie': 'sid=1; HttpOnly; Path=/' } : { location: '/sign-in?wrong=1' }).end();
      });
      return;
    }
    if (path.startsWith('/api/')) { res.writeHead(201, { 'content-type': 'application/json' }).end('{}'); return; }
    if (path === '/sign-in') return page('<h1>Sign in</h1><form method="post" action="/session"><label>Email <input name="email"></label><label>Password <input name="password" type="password"></label><button>Sign in</button></form>');
    if (!signedIn) { res.writeHead(303, { location: '/sign-in' }).end(); return; }
    const leak = JSON.stringify(PASSWORD).replace(/</g, '\\u003c');
    page(`<h1>Hello ${EMAIL}</h1><p id="p"></p><button onclick="fetch('/api/books',{method:'POST'}).then(()=>{document.querySelector('h2').textContent='Saved'}).catch(()=>{document.querySelector('h2').textContent='Not saved'})">Add a book</button><h2>Shelf</h2>
      <script>document.getElementById('p').textContent='Your password is '+${leak}; console.error('signed in with '+${leak}); localStorage.setItem('last', ${leak}); fetch('/api/me?p='+encodeURIComponent(${leak}));</script>`);
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return { origin: `http://localhost:${String((server.address() as AddressInfo).port)}`, hits, tried, close: async () => { server.closeAllConnections(); await new Promise<void>((r) => server.close(() => r())); } };
}

const steps = [
  { event: { kind: 'navigate', payload: '/sign-in' } }, { event: { kind: 'fill', payload: '{{secret.owner_email}}' }, targetName: 'Email' },
  { event: { kind: 'fill', payload: '{{secret.owner_password}}' }, targetName: 'Password' }, { event: { kind: 'click' }, targetName: 'Sign in', locator: { role: 'button' } },
];
const doneWhen = [{ kind: 'text', contains: 'Your password is' }];

const leaked = (text: string): string[] => [EMAIL, PASSWORD].flatMap(secretForms).filter((f) => text.includes(f));
const files = (dir: string): string[] => readdirSync(dir).flatMap((f) => { const p = join(dir, f); return statSync(p).isDirectory() ? files(p) : [p]; });

describe.skipIf(!AB_BIN)('signing in, in a real browser', () => {
  const priv = privateAgentBrowserEnv();
  const env: NodeJS.ProcessEnv = { ...priv.env, HOIKE_SECRET_OWNER_EMAIL: EMAIL, HOIKE_SECRET_OWNER_PASSWORD: PASSWORD };
  const made: Array<{ session: string; driver: ReturnType<typeof createAgentBrowserDriver> }> = [];
  const said: string[] = [];
  const createDriver: SessionDriverFactory = (session, o) => {
    said.push(JSON.stringify(o.env)); // what the browser's processes are given
    const driver = createAgentBrowserDriver(session, { binary: AB_BIN!, env: o.env, initScript: o.initScript });
    made.push({ session, driver });
    return driver;
  };
  let app: Awaited<ReturnType<typeof signInApp>>;
  let dir: string;
  let stop: (() => Promise<void>) | undefined;
  const posts = (): string[] => app.hits.filter((h) => h.startsWith('POST'));

  // Whatever is logged, by anything in this process, is searched with the rest.
  const logs = [vi.spyOn(process.stderr, 'write'), vi.spyOn(process.stdout, 'write')];
  const consoles = (['log', 'info', 'warn', 'error'] as const).map((k) => vi.spyOn(console, k));
  const logged = (): string => [...logs, ...consoles].flatMap((l) => l.mock.calls.map((c) => c.map(String).join(' '))).join('\n');

  beforeAll(async () => { app = await signInApp(); env.HOIKE_SECRETS_SITES = app.origin; dir = mkdtempSync(join(tmpdir(), 'hoike-signin-')); });
  afterAll(async () => {
    await stop?.();
    for (const m of made) await closeBrowser(m.driver, { session: m.session, dir: priv.dir });
    await app.close();
    priv.cleanup();
    rmSync(dir, { recursive: true, force: true });
  }, 60_000);

  it('a job signs in, then only looks, and no event holds the password', async () => {
    const events: JobEvent[] = [];
    const job = {
      contract: CONTRACT_VERSION, jobId: 'job_1', leaseId: 'lease_1', kind: 'journey', capture: 'full', maxSeconds: 100, secrets: ['owner_email', 'owner_password'],
      target: { product: { id: 'books' }, environment: { id: 'e', name: 'staging' }, baseUrl: `${app.origin}/`, baseUrls: { web: `${app.origin}/` }, allowedOrigins: [app.origin], refusedHosts: [] },
      signIn: { how: 'recipe', role: 'owner', steps, doneWhen, origins: [] }, safety: { writes: 'none', rules: readOnlyRules([app.origin]) }, browser: { device: 'Desktop' },
      work: { journeyId: 'j', name: 'Look', role: 'owner', window: {}, templates: { tag: 'hk000001' }, checks: [], steps: [
        { id: 's1', event: { kind: 'navigate', payload: '/?again=1' }, checks: [{ kind: 'text', contains: 'Your password is' }] },
        { id: 's2', event: { kind: 'click' }, targetName: 'Add a book' },
      ] },
    } as unknown as Job;
    await makeExecutor({ keyType: 'customer', version: '1', env, createDriver, secrets: storeFor([app.origin], { owner_email: EMAIL, owner_password: PASSWORD }) })(job, { signal: new AbortController().signal, lost: false, emit: async (e: JobEvent) => { events.push(e); } } as never);
    const steps_ = events.filter((e) => e.type === 'step');
    expect(events.map((e) => e.type).filter((t) => t !== 'stage' && t !== 'picture'), JSON.stringify(events.at(-1))).toEqual(['started', 'step', 'step', 'finished']);
    expect(steps_[0]).toMatchObject({ status: 'pass' });
    expect(app.tried).toEqual([`${EMAIL}|${PASSWORD}`]);
    expect(posts()).toEqual(['POST /session']); // the sign-in went through; the write after it did not
    expect(leaked(JSON.stringify(events))).toEqual([]);
    expect(JSON.stringify(events)).toContain('[redacted]');
  }, 120_000);

  it('a second job reuses the first one’s session: one sign-in, and the saved file holds no password (PW1)', async () => {
    const sessions = savedSessionsIn(join(dir, 'sessions'));
    const job = (id: string) => ({
      contract: CONTRACT_VERSION, jobId: id, leaseId: 'lease_1', kind: 'journey', capture: 'full', maxSeconds: 100, secrets: ['owner_email', 'owner_password'],
      target: { product: { id: 'books' }, environment: { id: 'e', name: 'staging' }, baseUrl: `${app.origin}/`, baseUrls: { web: `${app.origin}/` }, allowedOrigins: [app.origin], refusedHosts: [] },
      signIn: { how: 'recipe', role: 'owner', steps, doneWhen, origins: [] }, safety: { writes: 'none', rules: readOnlyRules([app.origin]) }, browser: { device: 'Desktop' },
      work: { journeyId: 'j', name: 'Look', role: 'owner', window: {}, templates: { tag: 'hk000001' }, checks: [], steps: [
        { id: 's1', event: { kind: 'navigate', payload: '/?again=1' }, checks: [{ kind: 'text', contains: 'Your password is' }] },
      ] },
    } as unknown as Job);
    const execute = makeExecutor({ keyType: 'customer', version: '1', env, createDriver, savedSessions: sessions, secrets: storeFor([app.origin], { owner_email: EMAIL, owner_password: PASSWORD }) });
    const before = app.tried.length;
    const events: JobEvent[] = [];
    for (const id of ['job_r1', 'job_r2']) await execute(job(id), { signal: new AbortController().signal, lost: false, emit: async (e: JobEvent) => { events.push(e); } } as never);
    expect(events.filter((e) => e.type === 'finished').map((e) => (e as { status: string }).status), JSON.stringify(events.filter((e) => e.type === 'finished'))).toEqual(['passed', 'passed']);
    expect(app.tried.length - before).toBe(1);
    const saved = files(join(dir, 'sessions'));
    expect(saved).toHaveLength(1);
    expect(statSync(saved[0]!).mode & 0o777).toBe(0o600);
    expect(readFileSync(saved[0]!, 'utf8')).toContain('"sid"');
    expect(leaked(readFileSync(saved[0]!, 'utf8'))).toEqual([]);
    expect(leaked(JSON.stringify(events))).toEqual([]);
    // The app forgets nothing, but the browser's cookie is gone: the reused session fails its check, and the runner signs in once more.
    const f = saved[0]!;
    const text = JSON.parse(readFileSync(f, 'utf8')) as { state: { cookies: Array<{ value: string }> } };
    for (const c of text.state.cookies) c.value = 'expired';
    writeFileSync(f, JSON.stringify(text), { mode: 0o600 });
    await execute(job('job_r3'), { signal: new AbortController().signal, lost: false, emit: async (e: JobEvent) => { events.push(e); } } as never);
    expect((events.at(-1) as { status: string }).status).toBe('passed');
    expect(app.tried.length - before).toBe(2);
  }, 180_000);

  it('Claude signs in by name, saves, replays with a report, and writes only when allowed; the password is in no answer and no file', async () => {
    const settingsFile = join(dir, 'settings.json');
    writeFileSync(settingsFile, JSON.stringify({ sites: [{ origin: app.origin, marking: 'test' }], allowOpenWrites: true, refusedHosts: [] }));
    const { server, shutdown } = createLocalServer({ dir: join(dir, '.hoike'), version: '0.0.0-test', env, settingsFile, session: { createDriver } });
    const client = new Client({ name: 'test', version: '1' }, { capabilities: {} });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(a), client.connect(b)]);
    stop = async () => { await shutdown(); await client.close(); };
    const call = async (name: string, args: Record<string, unknown> = {}): Promise<{ text: string; isError: boolean }> => {
      const r = await client.callTool({ name, arguments: args });
      const text = (r.content as Array<{ type: string; text?: string }>).filter((c) => c.type === 'text').map((c) => c.text).join('\n');
      said.push(text);
      return { text, isError: r.isError === true };
    };
    const before = posts().length;
    const opened = await call('open', { url: `${app.origin}/`, role: 'owner', signIn: { steps, doneWhen } });
    expect(opened.isError, opened.text).toBe(false);
    expect(opened.text).toContain('Signed in as owner');
    expect((await call('look', { extras: ['network', 'console', 'storage', 'snapshot', 'text', 'elements'] })).text).toContain('[redacted]');
    expect((await call('run_script', { script: 'document.body.innerText + localStorage.getItem("last")' })).text).toContain('[redacted]');
    await call('act', { steps: [{ event: { kind: 'click' }, targetName: 'Add a book' }] });
    expect(posts().slice(before)).toEqual(['POST /session']);
    expect((await call('act', { steps: [{ event: { kind: 'fill', payload: PASSWORD }, targetName: 'x' }] })).text).toContain('{{secret.owner_password}}');
    await call('close');

    const w = await call('open', { url: `${app.origin}/`, role: 'owner', writes: 'open' });
    expect(w.isError, w.text).toBe(false);
    const add = await call('act', { steps: [{ event: { kind: 'click' }, targetName: 'Add a book', checks: [{ kind: 'text', contains: 'Saved' }], wait: { for: { kind: 'text', contains: 'Saved' } } }] });
    expect(add.text).toMatch(/a POST to \/api\/books went through/);
    await call('save_journey', { name: 'Add a book' });
    await call('close');
    const n = posts().filter((p) => p === 'POST /api/books').length;
    expect(n).toBe(1);
    const r = await call('replay', { name: 'add-a-book', writes: 'open' });
    expect(r.text).toMatch(/^Passed/);
    expect(r.text).toContain('POST /api/books');
    expect(posts().filter((p) => p === 'POST /api/books')).toHaveLength(2);

    const kept = files(dir);
    expect(kept.some((f) => f.endsWith('report.html')) && kept.some((f) => f.endsWith('sign-in/owner.json'))).toBe(true);
    for (const f of kept) expect([f, leaked(readFileSync(f).toString('utf8'))]).toEqual([f, []]);
    expect(leaked(said.join('\n'))).toEqual([]);
    expect(leaked(logged())).toEqual([]);
    const result = kept.find((f) => f.endsWith('result.json'))!;
    expect(JSON.parse(readFileSync(result, 'utf8')).writes).toEqual([{ method: 'POST', path: '/session', status: 303 }, { step: 1, method: 'POST', path: '/api/books', status: 201 }]);
  }, 240_000);
});
