import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { RequestGuardSpec } from '../../core/driver.js';
import { createAgentBrowserDriver } from './agent-browser-driver.js';
import { AB_BIN, closeBrowser, privateAgentBrowserEnv, sleep } from './real-chrome.testkit.js';

// A journey's browser whose Chrome dies: agent-browser starts another by itself, and the first page of the app opens there behind the wall, or not at all.
//   HOIKE_AB_BIN=<agent-browser 0.27.0> npx vitest run src/medium/browser/wall-again.integration.test.ts
describe.skipIf(!AB_BIN)('a Chrome that died', () => {
  const hits: string[] = [];
  let priv: ReturnType<typeof privateAgentBrowserEnv>; let session = ''; let driver: ReturnType<typeof createAgentBrowserDriver>; let server: http.Server; let app = '';
  beforeEach(async () => {
    priv = privateAgentBrowserEnv(); hits.length = 0; session = `wa-${String(process.pid)}-${String(Date.now())}`;
    server = http.createServer((req, res) => {
      if (req.method !== 'GET' || req.url === '/blocked/a') hits.push(`${String(req.method)} ${String(req.url)}`);
      res.writeHead(200, { 'content-type': 'text/html' }).end(`<!doctype html><title>t</title><h1>${String(req.url)}</h1>${req.url === '/writes' ? `<a id="a" href="#x" ping="/w/ping">x</a><script>a.click();fetch('/w/fetch',{method:'POST'}).catch(()=>{});fetch('/blocked/a').catch(()=>{});new Image().src='/w/override?_method=PUT'</script>` : ''}`);
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    app = `http://localhost:${String((server.address() as AddressInfo).port)}`;
    const requestGuard: RequestGuardSpec = { origins: [app], blockUnsafe: true, blockEveryPath: true, allowUnsafePaths: [], deniedProcedures: [], deniedPaths: [] };
    driver = createAgentBrowserDriver(session, { binary: AB_BIN!, env: priv.env, requestGuard });
    await driver.open('about:blank');
    await driver.dispatch({ kind: 'navigate', payload: `${app}/plain` });
    expect(await driver.blockRoutes([`${app}/blocked/*`])).toEqual({ applied: true });
    expect(await driver.guardRequests(requestGuard)).toEqual({ applied: true });
  }, 60_000);
  afterEach(async () => { await closeBrowser(driver, { session, dir: priv.dir }); server.closeAllConnections(); await new Promise<void>((r) => server.close(() => r())); priv.cleanup(); }, 60_000);

  // Straight after the end, before anything here has heard of it, and once it has.
  it.each([0, 1_000])('opens the next page behind the wall, %i ms after', async (ms) => {
    const daemon = readFileSync(`${priv.dir}/${session}.pid`, 'utf8').trim();
    for (const p of execFileSync('pgrep', ['-P', daemon], { encoding: 'utf8' }).trim().split('\n')) process.kill(Number(p), 'SIGKILL');
    await sleep(ms);
    await driver.beginObservation();
    await driver.dispatch({ kind: 'navigate', payload: `${app}/writes` });
    await sleep(500);
    const seen = await driver.endObservation();
    expect((await driver.snapshot()).url).toContain('/writes');
    expect(hits).toEqual([]);
    expect(new Set(seen.blockedWrites?.map((b) => `${b.method} ${b.path}`))).toEqual(new Set(['POST /w/ping', 'POST /w/fetch', 'PUT /w/override']));
  }, 60_000);
});
