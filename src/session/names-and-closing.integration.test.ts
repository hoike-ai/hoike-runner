import http from 'node:http';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { BrowserDriver } from '../core/driver.js';
import { createAgentBrowserDriver } from '../medium/browser/agent-browser-driver.js';
import { AB_BIN, closeBrowser, privateAgentBrowserEnv, sleep } from '../medium/browser/real-chrome.testkit.js';
import { storeFor } from '../secrets/test-kit.js';
import { openSessionBrowser } from './browser.js';
import { SessionService } from './service.js';
import { done, send, sessionJob } from './session.testkit.js';

// From the fourth security review. What a close leaves behind, names and emails that cost a role its pictures, a GraphQL read beside a write, a close while a page is opening.
//   HOIKE_AB_BIN=<agent-browser 0.45.1> npx vitest run src/session/names-and-closing.integration.test.ts --maxWorkers=1
describe.skipIf(!AB_BIN)('sessions: names, closing, reads beside writes', () => {
  const priv = privateAgentBrowserEnv();
  const tmp = mkdtempSync('/tmp/z4-');
  const env = { ...priv.env, TMPDIR: tmp };
  const made: Array<{ session: string; driver: ReturnType<typeof createAgentBrowserDriver> }> = [];
  const hits: string[] = [];
  let server: http.Server; let app = ''; let s: SessionService;
  const createDriver = (session: string, o: any): any => { const driver = createAgentBrowserDriver(session, { binary: AB_BIN!, env: o.env, initScript: o.initScript }); made.push({ session, driver }); return driver; };
  const F = (label: string): string => `<label>${label} <input name="u"></label><label>Password <input name="password" type="password"></label>`;
  beforeAll(async () => {
    server = http.createServer((req, res) => {
      const u = new URL(req.url ?? '/', 'http://x'); const path = u.pathname;
      if (req.method === 'POST' && path === '/login') return void res.writeHead(303, { location: '/', 'set-cookie': 'sid=1; Path=/' }).end();
      if (req.method === 'POST' || req.headers['x-http-method-override'] !== undefined) { let b = ''; req.on('data', (c) => { b += String(c); }); req.on('end', () => { hits.push(`${path} ${b}`); }); if (path === '/graphql') return void res.writeHead(200, { 'content-type': 'application/json' }).end('{}'); }
      const who = (req.headers.cookie ?? '').includes('sid=1') ? u.searchParams.get('who') ?? 'owner@books.test' : 'nobody';
      const body = path === '/login' ? `<form method="post">${F(u.searchParams.get('label') ?? 'Email')}<button>Sign in</button></form>`
        : path === '/jslogin' ? `<form onsubmit="document.cookie='sid=1;path=/';location='/?who=booksadmin';return false">${F('User name')}<button>Sign in</button></form>`
          : path === '/gql' ? `<button onclick="Q('{a}')">Read</button><button onclick="Q('{a}');Q('mutation{b}')">Both</button><script>function Q(query){fetch('/graphql',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({query})}).catch(()=>{})}</script>`
            : path === '/override' ? `<script>setInterval(()=>fetch('/w/o',{headers:{'X-HTTP-Method-Override':'DELETE'}}).catch(()=>{}),20)</script>`
              : path === '/text' ? `<p>${u.searchParams.get('t') ?? ''}</p><label>Code <input></label>` : `<h1>${who === 'nobody' ? 'Out' : 'Hello owner'}</h1><p>Signed in as ${who}</p>`;
      res.writeHead(200, { 'content-type': 'text/html' }).end(`<!doctype html><title>t</title><main>${body}</main>`);
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    app = `http://localhost:${String((server.address() as AddressInfo).port)}`;
  }, 60_000);
  afterAll(async () => { for (const m of made) await closeBrowser(m.driver, { session: m.session, dir: priv.dir }); server.closeAllConnections(); await new Promise<void>((r) => server.close(() => r())); rmSync(tmp, { recursive: true, force: true }); priv.cleanup(); }, 60_000);
  const start = async (change?: (j: any) => void, secrets: Record<string, string> = {}): Promise<void> => {
    s = new SessionService({ keyType: 'customer', env, secrets: storeFor([app], secrets), createDriver } as any);
    const held = await s.hold(sessionJob(app, change)); expect(held.ok ? '' : held.message).toBe('');
    await done(s, 'open');
  };
  const profiles = (): string[] => readdirSync(tmp).filter((f) => f.startsWith('agent-browser-chrome-'));
  const chromes = (): number => execFileSync('ps', ['-axo', 'command'], { encoding: 'utf8' }).split('\n').filter((l) => l.includes(tmp) && !l.includes('--type=')).length;
  const fill = (targetName: string, payload: string): object => ({ event: { kind: 'fill', payload }, targetName });

  it('a close leaves no Chrome and no profile folder', async () => {
    const said: string[] = [];
    for (const how of ['shutdown', 'shutdown', 'close', 'forceClose'] as const) {
      const before = profiles().length;
      await start(); await send(s, 'execute', { steps: [{ event: { kind: 'navigate', payload: '/' } }] });
      const at = Date.now();
      if (how === 'shutdown') await s.shutdown(); else await (made.at(-1)!.driver as any)[how]();
      const took = Date.now() - at; await sleep(2_500);
      said.push(`${how}: ${String(took)}ms profiles+${String(profiles().length - before)} chromes=${String(chromes())}`);
      if (how !== 'shutdown') await s.shutdown();
    }
    process.stdout.write(`LEFT ${said.join(' | ')}\n`);
    expect(said.filter((x) => !x.endsWith('profiles+0 chromes=0'))).toEqual([]);
  }, 120_000);

  it.each([['Email', 'owner_email'], ['Email for your sign-in code', 'owner_email'], ['Email or passkey', 'owner_email']])('after a sign-in with the field %j, a page that shows the email keeps its picture', async (label, name) => {
    await start((j) => {
      j.signIn = { how: 'recipe', role: 'owner', origins: [], doneWhen: [{ kind: 'text', contains: 'Hello owner' }], steps: [{ event: { kind: 'navigate', payload: `/login?label=${encodeURIComponent(label)}` } }, fill(label, `{{secret.${name}}}`), fill('Password', '{{secret.owner_password}}'), { event: { kind: 'click' }, targetName: 'Sign in', locator: { role: 'button' } }] };
      j.secrets = [name, 'owner_password']; j.work.role = 'owner';
    }, { [name]: 'owner@books.test', owner_password: 'correct-horse-9' });
    const a = await send(s, 'execute', { picture: 'always', steps: [{ event: { kind: 'navigate', payload: '/' } }] }) as any;
    const { picture, ...rest } = a; await s.shutdown();
    process.stdout.write(`EMAIL ${label}: ${String(picture !== undefined)} ${JSON.stringify(rest).slice(0, 400)}\n`);
    expect(picture).toBeDefined();
  }, 60_000);

  const journey = async (secrets: Record<string, string>): Promise<{ d: BrowserDriver; end: () => Promise<void> }> => {
    const j = sessionJob(app, (x) => { x.kind = 'journey'; x.secrets = Object.keys(secrets); });
    const b = await openSessionBrowser(j as any, { settings: { refusedHosts: [] }, env, keyType: 'customer', secrets: storeFor([app], secrets), createDriver } as any, () => undefined);
    return { d: b.driver, end: () => b.close() };
  };
  const typeIn = async (d: BrowserDriver, field: string, payload: string): Promise<void> => {
    const ref = (await d.snapshot()).elements.find((e) => e.name === field)!.ref; await d.dispatch({ kind: 'fill', target: { ref }, payload });
  };
  const shot = (d: BrowserDriver): Promise<string> => d.screenshot!().then(() => 'kept', (e: Error) => e.message);

  it('a journey whose own steps sign in keeps its pictures when the app shows the user name', async () => {
    const { d, end } = await journey({ owner_name: 'booksadmin', owner_password: 'correct-horse-9' });
    try {
      await d.open(`${app}/jslogin`);
      await typeIn(d, 'User name', '{{secret.owner_name}}'); await typeIn(d, 'Password', '{{secret.owner_password}}');
      await d.dispatch({ kind: 'click', target: { ref: (await d.snapshot()).elements.find((e) => e.name === 'Sign in' && e.role === 'button')!.ref } }); await sleep(800);
      const text = JSON.stringify(await d.snapshot()).includes('Hello owner');
      const got = await shot(d);
      process.stdout.write(`STEPNAME in=${String(text)} ${got}\n`);
      expect([text, got]).toEqual([true, 'kept']);
    } finally { await end(); }
  }, 60_000);

  it('a PIN and an ordinary date', async () => {
    const { d, end } = await journey({ owner_pin: '1229' });
    try {
      await d.open(`${app}/text`); await typeIn(d, 'Code', '{{secret.owner_pin}}');
      const out: string[] = [];
      for (const t of ['Books', '2026-12-29', 'Dec 12 - 29', '12/29/2026']) { await d.open(`${app}/text?t=${encodeURIComponent(t)}`); out.push(`${t}: ${await shot(d)}`); }
      process.stdout.write(`PIN ${out.join(' | ')}\n`);
      expect(out.filter((x) => !x.endsWith('kept'))).toEqual([]);
    } finally { await end(); }
  }, 60_000);

  it('a GraphQL read passes, and a write beside it fails the step', async () => {
    await start(); hits.length = 0; const out: string[] = [];
    for (const b of ['Read', 'Both']) {
      const a = await send(s, 'execute', { steps: [{ event: { kind: 'navigate', payload: '/gql' } }, { event: { kind: 'click' }, targetName: b, locator: { role: 'button' } }] }) as any;
      out.push(`${b}: ${a.ok ? a.outcomes.map((o: any) => `${o.status} ${(o.reason ?? '').slice(0, 200)}`).join(',') : a.message}`);
    }
    await s.shutdown();
    process.stdout.write(`GQL ${out.join(' | ')} hits=${JSON.stringify(hits)}\n`);
    expect(hits.filter((h) => h.includes('mutation'))).toEqual([]);
    expect(out[0]).not.toContain('blocked by'); expect(out[1]).toMatch(/^Both: pass ,fail POST \/graphql: blocked by/);
  }, 60_000);

  it.each([200, 600, 1000, 1500, 60, 400, 0, 20, 60, 100])('a close with one page still opening (%i ms in) lets no write out and leaves no Chrome', async (ms) => {
    await start(); hits.length = 0; const d = made.at(-1)!.driver as any;
    const one = d.open(`${app}/override`).then(() => 'opened', (e: Error) => e.message.slice(0, 120));
    await sleep(ms); const before = hits.length;
    await d.close(); const said = await one; await sleep(2_000);
    const left = chromes(); await d.close().catch(() => undefined); await s.shutdown();
    process.stdout.write(`ONE ${String(ms)} ${said} before=${String(before)} after=${String(hits.length - before)} chromes=${String(left)}\n`);
    expect([hits.length, left]).toEqual([0, 0]);
  }, 60_000);
});
