import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createAgentBrowserDriver } from '../medium/browser/agent-browser-driver.js';
import { AB_BIN, closeBrowser, privateAgentBrowserEnv, sleep } from '../medium/browser/real-chrome.testkit.js';
import { storeFor } from '../secrets/test-kit.js';
import { SessionService } from './service.js';
import { done, send, sessionJob } from './session.testkit.js';

// From the third security review. What gets out while a read-only session is closed on purpose; a user name that is not an email address; a page that keeps asking to close.
//   HOIKE_AB_BIN=<agent-browser 0.27.0> npx vitest run src/session/close-on-purpose.integration.test.ts --maxWorkers=1
describe.skipIf(!AB_BIN)('a session that closes, a user name on the page, a page that asks to close', () => {
  const priv = privateAgentBrowserEnv();
  const made: Array<{ session: string; driver: ReturnType<typeof createAgentBrowserDriver> }> = [];
  const hits: Array<{ at: number; what: string }> = [];
  let server: http.Server; let app = ''; let s: SessionService;
  beforeAll(async () => {
    server = http.createServer((req, res) => {
      const path = (req.url ?? '/').split('?')[0]!;
      const over = req.headers['x-http-method-override'];
      if (req.method === 'POST' && path === '/login') return void res.writeHead(303, { location: '/', 'set-cookie': 'sid=1; Path=/' }).end();
      if (over !== undefined || !['GET', 'HEAD'].includes(req.method ?? '')) hits.push({ at: Date.now(), what: `${req.method ?? ''} ${path} ${String(over)}` });
      const inside = (req.headers.cookie ?? '').includes('sid=1');
      const body = path === '/login' ? '<form method="post"><label>User name <input name="u"></label><label>Password <input name="password" type="password"></label><button>Sign in</button></form>'
        : path === '/override' ? `<script>setInterval(()=>fetch('/w/override',{headers:{'X-HTTP-Method-Override':'DELETE'}}).catch(()=>{}),20)</script>`
          : path === '/once' ? `<script>window.close()</script>` : path === '/closing' || path === '/slowclosing' ? `<script>setInterval(()=>window.close(),${path === '/closing' ? '50' : '1000'})</script>`
            : path === '/oauth' ? `<p id="p">Waiting</p><script>addEventListener('message',e=>{p.textContent='Connected '+e.data});addEventListener('load',()=>{window.w=window.open('/callback');const t=setInterval(()=>{if(w.closed){clearInterval(t);document.title='closed'}},50)})</script>`
              : path === '/callback' ? `<script>opener.postMessage('ok','*');window.close()</script>` : `<h1>${inside ? 'Hello owner' : 'Out'}</h1><p>Signed in as ${inside ? 'booksadmin' : 'nobody'}</p>`;
      res.writeHead(200, { 'content-type': 'text/html' }).end(`<!doctype html><title>t</title><main>${body}</main>`);
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    app = `http://localhost:${String((server.address() as AddressInfo).port)}`;
  }, 60_000);
  afterAll(async () => { for (const m of made) await closeBrowser(m.driver, { session: m.session, dir: priv.dir }); server.closeAllConnections(); await new Promise<void>((r) => server.close(() => r())); priv.cleanup(); }, 60_000);
  const start = async (change?: (j: any) => void, secrets: Record<string, string> = {}): Promise<void> => {
    s = new SessionService({ keyType: 'customer', env: priv.env, secrets: storeFor([app], secrets),
      createDriver: (session, o) => { const driver = createAgentBrowserDriver(session, { binary: AB_BIN!, env: o.env, initScript: o.initScript }); made.push({ session, driver }); return driver; } });
    const held = await s.hold(sessionJob(app, change));
    expect(held.ok ? '' : held.message).toBe('');
    await done(s, 'open');
  };
  const nav = async (payload: string): Promise<string> => { const a = await send(s, 'execute', { steps: [{ event: { kind: 'navigate', payload } }] }) as any; return a.ok ? `${a.outcomes[0].status} ${(a.outcomes[0].reason ?? '').slice(0, 160)}` : `${a.code} ${a.message}`; };

  it.each([1, 2, 3])('no write goes out while the session is closed on purpose (%i)', async () => {
    await start(); hits.length = 0;
    const said = await nav('/override'); await sleep(500);
    const before = hits.length; const at = Date.now();
    await s.shutdown(); await sleep(500);
    process.stdout.write(`CLOSE step=${said} before=${String(before)} during=${String(hits.length - before)} from=${String((hits[0]?.at ?? at) - at)} to=${String((hits.at(-1)?.at ?? at) - at)}ms\n`);
    expect([before, hits.length]).toEqual([0, 0]);
  }, 60_000);

  it.each(['close', 'forceClose', 'close', 'forceClose', 'close', 'forceClose'] as const)('no write goes out while the browser itself is told to end by %s', async (how) => {
    await start(); hits.length = 0;
    await nav('/override'); await sleep(300);
    const before = hits.length;
    await made.at(-1)!.driver[how]!(); await sleep(500);
    expect([before, hits.length]).toEqual([0, 0]);
    await s.shutdown();
  }, 60_000);

  it('a session keeps its pictures when the app shows the user name', async () => {
    const f = (n: string, payload: string): object => ({ event: { kind: 'fill', payload }, targetName: n });
    await start((j) => {
      j.signIn = { how: 'recipe', role: 'owner', origins: [], doneWhen: [{ kind: 'text', contains: 'Hello owner' }], steps: [{ event: { kind: 'navigate', payload: '/login' } }, f('User name', '{{secret.owner_name}}'), f('Password', '{{secret.owner_password}}'), { event: { kind: 'click' }, targetName: 'Sign in', locator: { role: 'button' } }] };
      j.secrets = ['owner_name', 'owner_password']; j.work.role = 'owner';
    }, { owner_name: 'booksadmin', owner_password: 'correct-horse-9' });
    const a = await send(s, 'execute', { picture: 'always', steps: [{ event: { kind: 'navigate', payload: '/' } }] }) as any;
    const { picture, ...rest } = a;
    process.stdout.write(`USERNAME picture=${String(picture !== undefined)} ${JSON.stringify(rest).slice(0, 500)}\n`);
    await s.shutdown();
    expect(picture).toBeDefined();
  }, 60_000);

  it.each([[['/', '/once', '/']], [['/', '/closing', '/']], [['/', '/slowclosing', '/']], [['/', '/', '/oauth']]])('closing: %j', async (paths) => {
    await start(); const t: string[] = [];
    for (const p of paths) { const at = Date.now(); const r = await Promise.race([nav(p), sleep(Number(process.env['STUCK_MS'] ?? 35_000)).then(() => 'STUCK')]); process.stdout.write(`STEP ${p} ${r} ${String(Date.now() - at)}ms\n`); t.push(`${p} ${r} ${String(Date.now() - at)}ms`); }
    expect(t.join()).not.toMatch(/STUCK|session_lost/);
    if (!paths.includes('/oauth')) { await s.shutdown(); return; }
    await sleep(700);
    const seen = JSON.stringify(await send(s, 'execute', { steps: [{ event: { kind: 'script', payload: `document.title+' '+document.getElementById('p').textContent` } }] })).slice(0, 700);
    process.stdout.write(`CLOSING ${t.join(' | ')}\nOAUTH ${seen}\n`);
    await s.shutdown();
  }, 400_000);
});
