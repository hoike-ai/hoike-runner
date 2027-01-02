import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import net from 'node:net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { RequestGuardSpec } from '../../core/driver.js';
import { createAgentBrowserDriver } from './agent-browser-driver.js';
import { connectCdp } from './cdp.js';
import { defaultExec } from './cli.js';
import { AB_BIN, closeBrowser, privateAgentBrowserEnv, probeServer, sleep, type ProbeServer } from './real-chrome.testkit.js';
import { processRunning } from './session-kill.js';

// agent-browser's stream port: open for whoever starts a session, closed by the time the driver hands the browser out, and closed again in the Chrome that takes a dead one's place.
//   HOIKE_AB_BIN=<agent-browser 0.45.1> npx vitest run src/medium/browser/stream-off.integration.test.ts
const accepts = (port: number): Promise<boolean> => new Promise((resolve) => {
  const c = net.connect(port, '127.0.0.1');
  c.on('connect', () => { c.destroy(); resolve(true); });
  c.on('error', () => resolve(false));
});

describe.skipIf(!AB_BIN)('the stream port', () => {
  let priv: ReturnType<typeof privateAgentBrowserEnv>; let session = ''; let driver: ReturnType<typeof createAgentBrowserDriver> | undefined; let server: ProbeServer;
  const ab = async (...args: string[]): Promise<{ success: boolean; data: { enabled?: boolean; port?: number | null; cdpUrl?: string } }> =>
    JSON.parse((await defaultExec(AB_BIN!, ['--json', '--session', session, ...args], { timeoutMs: 30_000, env: priv.env })).stdout) as never;
  const daemon = (): number => Number(readFileSync(`${priv.dir}/${session}.pid`, 'utf8').trim());
  const chrome = (): number[] => execFileSync('pgrep', ['-P', String(daemon())], { encoding: 'utf8' }).trim().split('\n').map(Number);
  /** The port the daemon says it streams on, or null. */
  const port = async (): Promise<number | null> => (await ab('stream', 'status')).data.port ?? null;

  beforeEach(async () => { priv = privateAgentBrowserEnv(); session = `so-${String(process.pid)}-${String(Date.now())}`; server = await probeServer({ '/': '<!doctype html><title>t</title><h1>hi</h1>' }); });
  afterEach(async () => { await closeBrowser(driver, { session, dir: priv.dir }); driver = undefined; await server.close(); priv.cleanup(); }, 60_000);

  it('is open on a browser that agent-browser starts by itself', async () => {
    await ab('open', 'about:blank');
    const p = await port();
    expect(p).toBeGreaterThan(0);
    expect(await accepts(p!)).toBe(true);
  }, 60_000);

  // The port is read from the daemon's own file the moment the daemon has written it, before the driver has closed it.
  it('is closed once the driver has opened its first page, and stays closed', async () => {
    driver = createAgentBrowserDriver(session, { binary: AB_BIN!, env: priv.env });
    let seen: number | undefined;
    const watching = setInterval(() => { try { seen ??= Number(readFileSync(`${priv.dir}/${session}.stream`, 'utf8').trim()); } catch { /* not there */ } }, 2);
    try { await driver.open('about:blank'); } finally { clearInterval(watching); }
    expect(await port()).toBeNull();
    expect(seen).toBeGreaterThan(0);
    expect(await accepts(seen!)).toBe(false);
    await driver.open(server.origin);
    expect(await port()).toBeNull();
  }, 60_000);

  /** A POST from the page that the guard in the page does not see: from a script world of its own, over DevTools. Only the wall can stop it. */
  const postPastThePage = async (path: string): Promise<string> => {
    const { cdpUrl } = (await ab('get', 'cdp-url')).data;
    const cdp = await connectCdp(cdpUrl!, { event: () => undefined });
    try {
      const pages = (await cdp.send('Target.getTargets')).result!['targetInfos'] as Array<{ targetId: string; type: string; url: string }>;
      const { targetId } = pages.find((t) => t.type === 'page' && t.url.startsWith(server.origin))!;
      const sessionId = String((await cdp.send('Target.attachToTarget', { targetId, flatten: true })).result!['sessionId']);
      const { frame } = (await cdp.send('Page.getFrameTree', {}, sessionId)).result!['frameTree'] as { frame: { id: string } };
      const contextId = (await cdp.send('Page.createIsolatedWorld', { frameId: frame.id }, sessionId)).result!['executionContextId'];
      const answer = await cdp.send('Runtime.evaluate', { contextId, awaitPromise: true, returnByValue: true, expression: `fetch(${JSON.stringify(path)}, { method: 'POST' }).then(() => 'sent', () => 'blocked')` }, sessionId);
      return String((answer.result!['result'] as { value?: unknown }).value);
    } finally { cdp.end(); }
  };

  it.each(['its Chrome', 'its daemon', 'its Chrome and its daemon'])('is closed again, and the wall is up, after the death of %s and the next command', async (what) => {
    const requestGuard: RequestGuardSpec = { origins: [server.origin], blockUnsafe: true, blockEveryPath: true, allowUnsafePaths: [], deniedProcedures: [], deniedPaths: [] };
    driver = createAgentBrowserDriver(session, { binary: AB_BIN!, env: priv.env, requestGuard });
    await driver.open('about:blank');
    await driver.open(server.origin);
    expect((await driver.guardRequests(requestGuard)).applied).toBe(true);
    expect(await postPastThePage('/w/before')).toBe('blocked');
    const before = daemon();
    const old = chrome();
    if (what === 'its Chrome') {
      // The daemon stays, and would keep the port closed by itself. Opened by hand, only a second close shuts it.
      await ab('stream', 'enable');
      expect(await port()).toBeGreaterThan(0);
    }
    for (const p of [...(what === 'its Chrome' ? [] : [before]), ...(what === 'its daemon' ? [] : old)]) process.kill(p, 'SIGKILL');
    await sleep(1_000);
    if (what === 'its daemon') expect(await processRunning(old[0]!)).toBe(true); // its Chrome outlived it
    await driver.dispatch({ kind: 'navigate', payload: server.origin });
    expect(daemon() === before).toBe(what === 'its Chrome');
    expect(await port()).toBeNull();
    expect(await postPastThePage('/w/after')).toBe('blocked');
    expect(server.hits.filter((h) => h.startsWith('POST'))).toEqual([]);
    for (const p of old) expect(await processRunning(p)).toBe(false);
  }, 60_000);

  // `title` goes to the daemon's socket, which then finds nobody. `mouse` goes by the command line, which starts another daemon.
  it.each([['to its socket', false, ['get', 'title']], ['by the command line', true, ['mouse', 'move', '5', '5']]] as Array<[string, boolean, string[]]>)('no Chrome is left without the wall when the daemon dies just after the look at it, by a command that goes %s', async (_how, starts, command) => {
    const requestGuard: RequestGuardSpec = { origins: [server.origin], blockUnsafe: true, blockEveryPath: true, allowUnsafePaths: [], deniedProcedures: [], deniedPaths: [] };
    driver = createAgentBrowserDriver(session, { binary: AB_BIN!, env: priv.env, requestGuard });
    await driver.open('about:blank');
    await driver.open(server.origin);
    expect((await driver.guardRequests(requestGuard)).applied).toBe(true);
    const [before, old] = [daemon(), chrome()];
    // Right after the look, which is the last thing before the command goes.
    const d = driver as unknown as { checkDaemon(): Promise<void> };
    const look = d.checkDaemon.bind(driver);
    d.checkDaemon = async () => { await look(); d.checkDaemon = look; process.kill(before, 'SIGKILL'); await sleep(50); };
    await expect(driver.raw(command)).rejects.toThrow(/went away/);
    // At once, before any other command of the driver: a Chrome that came has its wall, and its port is closed.
    if (starts) {
      expect(daemon()).not.toBe(before);
      expect(await port()).toBeNull();
      expect(driver.walled).toBe(true);
    } else expect(daemon()).toBe(before); // the dead one's file: no other was started
    await driver.dispatch({ kind: 'navigate', payload: server.origin });
    expect(daemon()).not.toBe(before);
    expect(await port()).toBeNull();
    expect(await postPastThePage('/w/after')).toBe('blocked');
    expect(server.hits.filter((h) => h.startsWith('POST'))).toEqual([]);
    for (const p of old) expect(await processRunning(p)).toBe(false);
  }, 60_000);
});
