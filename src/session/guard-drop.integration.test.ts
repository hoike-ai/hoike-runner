import { execFileSync } from 'node:child_process';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createAgentBrowserDriver } from '../medium/browser/agent-browser-driver.js';
import { AB_BIN, closeBrowser, privateAgentBrowserEnv, sleep } from '../medium/browser/real-chrome.testkit.js';
import { storeFor } from '../secrets/test-kit.js';
import { SessionService } from './service.js';
import { done, send, sessionJob } from './session.testkit.js';

// The guard's own connection ends in the middle of a read-only session, while the page keeps sending pings (a write only the network guard stops).
const sockets: WebSocket[] = [];
const Real = globalThis.WebSocket;
globalThis.WebSocket = class extends Real { constructor(u: string | URL, p?: string | string[]) { super(u, p); if (String(u).includes('/devtools/browser/')) sockets.push(this); } } as typeof WebSocket;

//   HOIKE_AB_BIN=<agent-browser 0.45.1> npx vitest run src/session/guard-drop.integration.test.ts
describe.skipIf(!AB_BIN)('guard connection and bodies', () => {
  const priv = privateAgentBrowserEnv();
  const made: Array<{ session: string; driver: ReturnType<typeof createAgentBrowserDriver> }> = [];
  const hits: Array<{ at: number; what: string }> = [];
  let server: http.Server; let app = ''; let s: SessionService;
  beforeAll(async () => {
    server = http.createServer((req, res) => {
      const path = (req.url ?? '/').split('?')[0]!;
      if (req.method !== 'GET') hits.push({ at: Date.now(), what: `${req.method} ${path}` });
      req.resume();
      const q = (extra: string): string => `<script>addEventListener('load',()=>fetch('/graphql',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({query:'query A($a:String){a(b:$a)}',variables:{a:${extra}}})}).catch(()=>{}))</script>`;
      const body = path === '/pings' ? `<a id="a" href="#x" ping="/w/ping">x</a><script>setInterval(()=>a.click(),20)</script>`
        : path === '/small' ? q(`'x'`) : path === '/okina' ? q(`'Hoʻike 🌺'`) : path === '/big' ? q(`'x'.repeat(400000)`) : '';
      res.writeHead(200, { 'content-type': path === '/graphql' ? 'application/json' : 'text/html' }).end(path === '/graphql' ? '{}' : `<!doctype html><title>t</title><body><h1>Page</h1>${body}</body>`);
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    app = `http://localhost:${String((server.address() as AddressInfo).port)}`;
    await fresh();
  }, 90_000);
  const fresh = async (): Promise<void> => {
    s = new SessionService({ keyType: 'customer', env: priv.env, secrets: storeFor([], {}),
      createDriver: (session, o) => { const driver = createAgentBrowserDriver(session, { binary: AB_BIN!, env: o.env, initScript: o.initScript }); made.push({ session, driver }); return driver; } });
    const held = await s.hold(sessionJob(app));
    expect(held.ok ? '' : held.message).toBe('');
    await done(s, 'open');
  };
  afterAll(async () => {
    await s.shutdown();
    for (const m of made) await closeBrowser(m.driver, { session: m.session, dir: priv.dir });
    server.closeAllConnections(); await new Promise<void>((r) => server.close(() => r())); priv.cleanup();
  }, 60_000);

  it.each(['small', 'okina', 'big'])('a GraphQL read goes through (%s)', async (p) => {
    hits.length = 0;
    const o = (await done(s, 'execute', { steps: [{ event: { kind: 'navigate', payload: `/${p}` } }] })).outcomes[0]!;
    await sleep(800);
    process.stdout.write(`GQL ${p}: ${JSON.stringify(hits.map((h) => h.what))} ${o.status} ${(o.reason ?? '').slice(0, 160)}\n`);
    expect([hits.map((h) => h.what), o.status]).toEqual([['POST /graphql'], 'pass']);
  }, 60_000);

  it('after Chrome dies, the next page is held again or the session is over', async () => {
    const port = new URL(sockets.at(-1)!.url).port;
    const pid = Number(execFileSync('lsof', ['-t', `-iTCP:${port}`, '-sTCP:LISTEN'], { encoding: 'utf8' }).trim().split('\n')[0]);
    process.kill(pid, 'SIGKILL'); await sleep(1500); hits.length = 0;
    const next = await send(s, 'execute', { steps: [{ event: { kind: 'navigate', payload: '/pings' } }] });
    await sleep(1000);
    process.stdout.write(`DIED writes=${String(hits.length)} next=${JSON.stringify(next).slice(0, 300)}\n`);
    expect(hits).toEqual([]);
  }, 60_000);

  it('no write goes out when the guard loses its connection', async () => {
    await s.shutdown(); // the session before is over: its browser died
    await fresh();
    await done(s, 'execute', { steps: [{ event: { kind: 'navigate', payload: '/pings' } }] });
    hits.length = 0; await sleep(500);
    expect(hits).toEqual([]);
    const at = Date.now();
    sockets.at(-1)!.close();
    await sleep(6000);
    const next = await send(s, 'execute', { steps: [{ event: { kind: 'navigate', payload: '/' } }] });
    process.stdout.write(`DROP writes=${String(hits.length)} first=${String((hits[0]?.at ?? at) - at)}ms last=${String((hits.at(-1)?.at ?? at) - at)}ms next=${JSON.stringify(next).slice(0, 400)}\n`);
    expect(hits.length).toBe(0);
  }, 60_000);
});
