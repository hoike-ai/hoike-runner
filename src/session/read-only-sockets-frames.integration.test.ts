import { execFile } from 'node:child_process';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createAgentBrowserDriver } from '../medium/browser/agent-browser-driver.js';
import { startNetworkGuard } from '../medium/browser/network-guard.js';
import { requestGuardScript } from '../medium/browser/request-guard.js';
import { AB_BIN, closeBrowser, privateAgentBrowserEnv, sleep } from '../medium/browser/real-chrome.testkit.js';
import { storeFor } from '../secrets/test-kit.js';
import { SessionService } from './service.js';
import { done, sessionJob } from './session.testkit.js';

const W = (s: string): string => `<script>window.addEventListener('load',()=>{${s}})</script>`;
const U = (n: string): string => `'ws://'+location.host+'/ws/${n}'`;
const ROADS: Record<string, string> = {
  subclass: W(`class X extends WebSocket{};new X(${U('subclass')})`),
  reflect: W(`Reflect.construct(WebSocket,[${U('reflect')}])`),
  relative: W(`new WebSocket('/ws/relative')`),
  httpscheme: W(`new WebSocket(location.origin+'/ws/httpscheme')`),
  urlobject: W(`new WebSocket(new URL(${U('urlobject')}))`),
  sandbox: `<iframe sandbox="allow-scripts" src="/frame-sandbox"></iframe>`,
  sandboxdoc: `<iframe sandbox="allow-scripts" srcdoc="<script>new WebSocket('ws://HOST/ws/sandboxdoc')<\/script>"></iframe>`,
  dataframe: `<iframe src="data:text/html,<script>new WebSocket('ws://HOST/ws/dataframe')</script>"></iframe>`,
  blobframe: W(`const f=document.createElement('iframe');f.src=URL.createObjectURL(new Blob(["<script>new WebSocket('ws://HOST/ws/blobframe')<\\/script>"],{type:'text/html'}));document.body.append(f)`),
  jsframe: `<iframe src="javascript:new WebSocket('ws://HOST/ws/jsframe');''"></iframe>`,
  opened: W(`const w=window.open('');new w.WebSocket(${U('opened')})`),
  blobworker: W(`new Worker(URL.createObjectURL(new Blob(["new WebSocket('ws://HOST/ws/blobworker')"])))`),
  sandboxworker: `<iframe sandbox="allow-scripts" srcdoc="<script>new Worker(URL.createObjectURL(new Blob(['new WebSocket(\\'ws://HOST/ws/sandboxworker\\')'])))<\/script>"></iframe>`,
  crossframe: `<iframe src="http://127.0.0.1:PORT/cross"></iframe>`,
  crossworker: `<iframe src="http://127.0.0.1:PORT/crossworker"></iframe>`,
  serviceworker: W(`navigator.serviceWorker&&navigator.serviceWorker.register('/sw.js').catch(()=>{})`),
  sse: W(`new EventSource('/listen')`),
};
// No frame, whichever way a page makes one, and no worker in one opens a WebSocket to the app in a read-only browser: each has the guard before its first line.
//   HOIKE_AB_BIN=<agent-browser 0.45.1> npx vitest run src/session/read-only-sockets-frames.integration.test.ts
describe.skipIf(!AB_BIN)('live connections from frames and workers of a read-only browser', () => {
  const priv = privateAgentBrowserEnv();
  const made: Array<{ session: string; driver: ReturnType<typeof createAgentBrowserDriver> }> = [];
  const opened: string[] = [];
  let server: http.Server; let s: SessionService; let port = '';
  beforeAll(async () => {
    server = http.createServer((req, res) => {
      const p = (req.url ?? '/').split('?')[0]!;
      if (p === '/sw.js') return void res.writeHead(200, { 'content-type': 'text/javascript' }).end(`new WebSocket('ws://localhost:${port}/ws/serviceworker')`);
      const body = p === '/frame-sandbox' ? `<script>new WebSocket('ws://HOST/ws/sandbox')</script>` : p === '/cross' ? `<script>new WebSocket('ws://HOST/ws/cross')</script>`
        : p === '/crossworker' ? `<script>new Worker(URL.createObjectURL(new Blob(["new WebSocket('ws://HOST/ws/crossworker')"])))</script>` : p === '/bare' ? `<script>new WebSocket('ws://HOST/ws/listed');new WebSocket('ws://HOST/ws/bare')</script>` : ROADS[p.slice(1)] ?? '';
      res.writeHead(200, { 'content-type': 'text/html' }).end(`<!doctype html><title>t</title><body><h1>Page</h1>${body.replaceAll('HOST', `localhost:${port}`).replaceAll('PORT', port)}</body>`);
    });
    server.on('upgrade', (req, sock) => { opened.push(String(req.url)); sock.destroy(); });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    port = String((server.address() as AddressInfo).port);
    s = new SessionService({ keyType: 'customer', env: priv.env, secrets: storeFor([], {}),
      createDriver: (session, o) => { const driver = createAgentBrowserDriver(session, { binary: AB_BIN!, env: o.env, initScript: o.initScript }); made.push({ session, driver }); return driver; } });
    const held = await s.hold(sessionJob(`http://localhost:${port}`)); expect(held.ok ? '' : held.message).toBe('');
    await done(s, 'open');
  }, 90_000);
  afterAll(async () => { await s.shutdown(); for (const m of made) await closeBrowser(m.driver, { session: m.session, dir: priv.dir }); server.closeAllConnections(); await new Promise<void>((r) => server.close(() => r())); priv.cleanup(); }, 60_000);
  it.each(Object.keys(ROADS))('%s', async (road) => {
    opened.length = 0;
    const a = await done(s, 'execute', { steps: [{ event: { kind: 'navigate', payload: `/${road}` } }] });
    await sleep(1000);
    expect(opened).toEqual([]);
    expect([a.outcomes[0]!.status, a.outcomes[0]!.reason]).toEqual(['pass', undefined]);
  }, 60_000);

  it('what could not be stopped is said, never passed over', async () => {
    // A browser started without Hoʻike's own setting gives a sandboxed `srcdoc` frame a process of its own, and nobody can stop that one before it runs.
    const run = async (...args: string[]) => (JSON.parse((await promisify(execFile)(AB_BIN!, ['--json', '--session', 'gaps', ...args], { env: priv.env })).stdout) as { data: { cdpUrl?: string } }).data;
    const spec = { origins: [`http://localhost:${port}`], blockUnsafe: true, blockEveryPath: true, allowUnsafePaths: [], deniedProcedures: [], deniedPaths: [] };
    await run('open', 'about:blank');
    try {
      const { cdpUrl } = await run('get', 'cdp-url');
      const guarded = await startNetworkGuard({ cdpUrl: cdpUrl!, initScript: requestGuardScript(spec), onLost: () => undefined });
      expect(await guarded.arm(spec)).toBe(true);
      await run('open', `http://localhost:${port}/sandboxdoc`);
      await guarded.answers();
      expect(guarded.take().gaps.join()).toMatch(/a frame of this page started before Hoʻike could guard it/);
      // And a page with no guard in it at all.
      const bare = await startNetworkGuard({ cdpUrl: cdpUrl!, initScript: '0', onLost: () => undefined });
      expect(await bare.arm({ ...spec, readCalls: [{ method: 'POST', path: '^/ws/listed$' }] })).toBe(true);
      guarded.release();
      await run('tab', 'new', `http://localhost:${port}/bare`);
      await sleep(500);
      expect(bare.take().gaps).toEqual([expect.stringMatching(/opened a live connection \(WebSocket\) to \/ws\/bare that this read-only browser could not stop/)]);
      bare.release();
    } finally { await run('close').catch(() => undefined); }
  }, 60_000);
});
