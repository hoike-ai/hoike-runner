import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createAgentBrowserDriver } from '../medium/browser/agent-browser-driver.js';
import { AB_BIN, closeBrowser, privateAgentBrowserEnv, sleep } from '../medium/browser/real-chrome.testkit.js';
import { storeFor } from '../secrets/test-kit.js';
import { SessionService } from './service.js';
import { send, sessionJob } from './session.testkit.js';

// A tab that opens and closes must not end a read-only session (a), and a Chrome that died must come back held or not at all (b).
const Real = globalThis.WebSocket; const t0 = Date.now(); const log = (s: string): void => void process.stdout.write(`${process.env['TAG'] ?? 'new'} +${String(Date.now() - t0)} ${s}\n`);
globalThis.WebSocket = class extends Real { constructor(u: string | URL, p?: string | string[]) { super(u, p); if (String(u).includes('/devtools/')) { log('guard opens'); this.addEventListener('close', () => log('guard connection closed')); } } } as typeof WebSocket;
describe.skipIf(!AB_BIN)('popups and a dead Chrome', () => {
  let priv: ReturnType<typeof privateAgentBrowserEnv>; let session = ''; let driver: ReturnType<typeof createAgentBrowserDriver>;
  const hits: number[] = []; let life = 500; let server: http.Server; let s: SessionService;
  beforeEach(async () => {
    priv = privateAgentBrowserEnv(); hits.length = 0;
    server = http.createServer((req, res) => {
      if (req.method !== 'GET') hits.push(Date.now() - t0);
      const p = (req.url ?? '/').split('?')[0]!;
      const body = p === '/opens' ? `<script>addEventListener('load',()=>window.open('/closes'))</script>` : p === '/closes' ? `<script>setTimeout(()=>window.close(),${String(life)})</script>`
        : p === '/pings' ? `<a id="a" href="#x" ping="/w/ping">x</a><script>setInterval(()=>a.click(),50)</script>` : '';
      res.writeHead(200, { 'content-type': 'text/html' }).end(`<!doctype html><title>t</title><body><h1>Page</h1>${body}</body>`);
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    s = new SessionService({ keyType: 'customer', env: priv.env, secrets: storeFor([], {}),
      createDriver: (n, o) => { session = n; driver = createAgentBrowserDriver(n, { binary: AB_BIN!, env: o.env, initScript: o.initScript }); return driver; } });
    const held = await s.hold(sessionJob(`http://localhost:${String((server.address() as AddressInfo).port)}`));
    expect(held.ok ? '' : held.message).toBe('');
    await send(s, 'open');
  }, 60_000);
  afterEach(async () => { await s.shutdown(); await closeBrowser(driver, { session, dir: priv.dir }); server.closeAllConnections(); await new Promise<void>((r) => server.close(() => r())); priv.cleanup(); }, 60_000);
  const nav = async (payload: string): Promise<string> => {
    const a = await send(s, 'execute', { steps: [{ event: { kind: 'navigate', payload } }] }) as any;
    return a.ok ? `${a.outcomes[0].status} ${(a.outcomes[0].reason ?? '').slice(0, 200)}` : `${a.code} [${JSON.stringify(driver.closedReason?.())}]`;
  };
  it.each([200, 500, 3000, 200, 500, 3000, 500, 3000])('a: a popup that closes itself after %i ms', async (ms) => {
    life = ms;
    const at = Date.now(); const said: string[] = [];
    const quick = (p: string): Promise<string> => Promise.race([nav(p), sleep(12_000).then(() => { log(`waiting on: ${execFileSync('sh', ['-c', `ps -Ao args | grep '[a]gent-browser' | grep -- '${session}' | cut -c1-900 | sed 's/.*--session/--session/' | cut -c1-200`], { encoding: 'utf8' }).trim().replaceAll('\n', ' || ')}`); return 'STUCK'; })]);
    said.push(await quick('/opens')); await sleep(Math.max(1200, ms)); if (said[0] !== 'STUCK') said.push(await quick('/plain'));
    log(`POPUP life=${String(ms)} ${String(Date.now() - at)}ms ${JSON.stringify(said)}`);
    expect(said).toEqual(['pass ', 'pass ']);
  }, 60_000);
  it.each([1, 2])('b: Chrome is killed, round %i', async () => {
    const daemon = readFileSync(`${priv.dir}/${session}.pid`, 'utf8').trim();
    const chrome = execFileSync('pgrep', ['-P', daemon], { encoding: 'utf8' }).trim().split('\n').map(Number);
    log(`killing the test's own Chrome ${chrome.join()}`);
    for (const p of chrome) process.kill(p, 'SIGKILL');
    await sleep(1500);
    const first = await nav('/pings'); await sleep(1000); const second = await nav('/plain');
    log(`KILLED writes=${String(hits.length)} from=${String(hits[0])} to=${String(hits.at(-1))} first=${first} second=${second}`);
    expect(hits.length).toBe(0);
  }, 60_000);
});
