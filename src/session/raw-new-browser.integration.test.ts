import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createAgentBrowserDriver } from '../medium/browser/agent-browser-driver.js';
import { AB_BIN, closeBrowser, privateAgentBrowserEnv, sleep } from '../medium/browser/real-chrome.testkit.js';
import { storeFor } from '../secrets/test-kit.js';
import { SessionService } from './service.js';
import { raw, send, sessionJob } from './session.testkit.js';

// A flag that says how the browser starts would start another one, with no network guard, and a tab it opens would write.
describe.skipIf(!AB_BIN)('a raw command starts no other browser', () => {
  const priv = privateAgentBrowserEnv();
  const made: Array<{ session: string; driver: ReturnType<typeof createAgentBrowserDriver> }> = [];
  const hits: string[] = []; const seen: string[] = [];
  let app: http.Server; let origin = ''; let s: SessionService;
  beforeAll(async () => {
    app = http.createServer((req, res) => {
      const p = req.url ?? '/';
      seen.push(`${String(req.headers.host)}${p}`);
      if (req.method !== 'GET') hits.push(`${String(req.method)} ${p}`);
      if (p === '/popper') return void res.writeHead(200, { 'content-type': 'text/html' }).end(`<!doctype html><h1>P</h1><script>addEventListener('load',()=>{window.open('/popped')})</script>`);
      res.writeHead(200, { 'content-type': 'text/html' }).end(`<!doctype html><title>t</title><h1>Page</h1><script>setInterval(()=>{navigator.sendBeacon&&fetch('/w/x',{method:'POST'}).catch(()=>{})},30)</script>`);
    });
    app.on('upgrade', (req, sock) => { hits.push(`WS ${String(req.url)}`); sock.destroy(); });
    await new Promise<void>((r) => app.listen(0, '127.0.0.1', r));
    origin = `http://localhost:${String((app.address() as AddressInfo).port)}`;
  });
  afterAll(async () => { for (const m of made) await closeBrowser(m.driver, { session: m.session, dir: priv.dir }); app.closeAllConnections(); await new Promise<void>((r) => app.close(() => r())); priv.cleanup(); }, 60_000);
  const start = async (): Promise<void> => {
    s = new SessionService({ keyType: 'customer', env: priv.env, secrets: storeFor([], {}),
      createDriver: (session, o) => { const driver = createAgentBrowserDriver(session, { binary: AB_BIN!, env: o.env, initScript: o.initScript }); made.push({ session, driver }); return driver; } });
    const held = await s.hold(sessionJob(origin)); expect(held.ok ? '' : held.message).toBe('');
    await send(s, 'open');
  };
  const run = async (...argv: string[]): Promise<string> => { const a = await send(s, 'execute', raw(...argv)) as any; return (a.ok ? `${a.outcomes[0].status} ${a.outcomes[0].reason ?? ''}` : `${a.code} ${a.message}`).slice(0, 220); };

  it.each([[1], [2], [3]].flatMap(([n]) => ['', '--smooth-scrolling', '--ignore-https-errors'].map((f) => [f, n])))('a tab the page opens after [%s] sends no write (%i)', async (flag) => {
    await start(); hits.length = 0;
    const said = await run('open', `${origin}/popper`, ...(flag !== '' ? [flag as string] : []));
    await sleep(1500);
    if (flag !== '') expect(said).toContain('flag is not available through raw');
    await s.shutdown();
    expect(hits).toEqual([]);
  }, 60_000);
});
