import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { createAgentBrowserDriver } from './agent-browser-driver.js';
import { AgentBrowserCli } from './cli.js';
import { closeBrowser } from './real-chrome.testkit.js';
import type { RequestGuardSpec } from '../../core/driver.js';

// Opt-in: a real agent-browser (0.45.1) and Chrome against a local HTTP server.
//   HOIKE_AB_BIN=/path/to/agent-browser pnpm vitest run src/medium/browser/request-guard.integration.test.ts
// It never touches a network outside 127.0.0.1. What it proves, in a real browser: the guard installed with `addinitscript` is there in every
// page of the session (after a navigation too), a write to the app never reaches the server, a read does, the deny list is held until a step lifts
// it, and what was refused is reported through the console and taken out of it.
const BIN = process.env['HOIKE_AB_BIN'];

describe.skipIf(!BIN)('the in-page request guard in a real browser', () => {
  const session = `rg-it-${String(process.pid)}`;
  const bin = BIN ? { binary: BIN } : {};
  let driver: ReturnType<typeof createAgentBrowserDriver>;
  // The assertions read the page with script, which the driver's own typed command line refuses on purpose.
  const probe = new AgentBrowserCli({ session, ...bin });
  const evalJs = async <T>(js: string): Promise<T> => (await probe.run<{ result: T }>(['eval', js])).result;
  const hits: string[] = [];
  let server: http.Server;
  let base = '';

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      hits.push(`${req.method ?? ''} ${req.url ?? ''}`);
      const url = req.url ?? '/';
      if (url === '/sw.js') { res.writeHead(200, { 'content-type': 'text/javascript' }).end('// a worker that does nothing'); return; }
      if (url === '/' || url.startsWith('/second')) {
        res.writeHead(200, { 'content-type': 'text/html' }).end('<!doctype html><title>p</title><main><h1>probe</h1><form id="f" method="post" action="/api/groups"><button id="go" type="submit">Go</button></form></main>');
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' }).end('{"ok":true}');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
    // The guard is given to the driver as the browser is made: it is registered with the browser as it starts, for every page of the session.
    driver = createAgentBrowserDriver(session, { ...bin, requestGuard: spec() });
  });
  // Closed whatever the tests did, a failed one included: nothing is left running after this file.
  afterAll(async () => {
    await closeBrowser(driver as typeof driver | undefined, { session });
    server?.closeAllConnections();
    await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
  });

  const spec = (over: Partial<RequestGuardSpec> = {}): RequestGuardSpec => ({
    origins: [base], blockUnsafe: true, allowUnsafePaths: [],
    deniedProcedures: [{ proc: 'feedback.submit', why: 'feedback.submit emails the product team' }],
    deniedPaths: [{ pattern: '^/api/pray/why$', why: 'a paid model call' }],
    ...over,
  });
  const call = (path: string, method: string): Promise<string> =>
    evalJs<string>(`fetch(${JSON.stringify(path)}, { method: ${JSON.stringify(method)} }).then((r) => 'ok ' + r.status).catch((e) => 'blocked: ' + e.message)`);

  it('a read-only page blocks changes sent by unsafe methods: a POST never reaches the server, a GET does, before and after a navigation (opt-in)', async () => {
    await driver.open(`${base}/`);
    expect(await driver.guardRequests!(spec())).toEqual({ applied: true });
    expect(await call('/api/groups', 'POST')).toMatch(/^blocked: Hoike blocked this request: this browser is read-only/);
    expect(await call('/api/meetings/abcdef12', 'DELETE')).toMatch(/^blocked/);
    expect(await call('/api/groups', 'GET')).toBe('ok 200');
    // A new document gets the guard from the init script, before any of its own scripts.
    await driver.open(`${base}/second`);
    expect(await call('/api/groups', 'POST')).toMatch(/^blocked/);
    expect(await call('/api/groups', 'GET')).toBe('ok 200');
    expect(hits.filter((h) => h.startsWith('POST') || h.startsWith('DELETE'))).toEqual([]); // nothing was ever written
  }, 120_000);

  it('a QUERY is sent, and no service worker starts; a browser that may write starts one (opt-in)', async () => {
    const start = `navigator.serviceWorker.register('/sw.js').then(() => 'started', (e) => e.name + ': ' + e.message)`;
    await driver.open(`${base}/`);
    expect(await call('/api/groups', 'QUERY')).toBe('ok 200');
    expect(hits).toContain('QUERY /api/groups');
    expect(await evalJs<string>(start)).toBe('SecurityError: Hoike blocked this service worker: this browser is read-only');
    expect(hits).not.toContain('GET /sw.js');
    const open = createAgentBrowserDriver(`${session}-sw`, { ...bin, requestGuard: spec({ blockUnsafe: false }) });
    try {
      await open.open(`${base}/`);
      expect((await new AgentBrowserCli({ session: `${session}-sw`, ...bin }).run<{ result: string }>(['eval', start])).result).toBe('started');
    } finally {
      await closeBrowser(open, { session: `${session}-sw` });
    }
  }, 90_000);

  it('a form that posts to the app is stopped before it submits (opt-in)', async () => {
    await driver.open(`${base}/`);
    await evalJs('document.getElementById("go").click(); "clicked"');
    await new Promise((r) => setTimeout(r, 500));
    expect(hits.filter((h) => h.startsWith('POST'))).toEqual([]);
  }, 60_000);

  it('the observation reports what was refused, and takes the guard\'s lines out of the console (opt-in)', async () => {
    await driver.open(`${base}/`);
    await driver.beginObservation!();
    await call('/api/groups', 'POST');
    await call('/api/trpc/feedback.submit', 'POST');
    const obs = await driver.endObservation!();
    expect(obs.blockedWrites).toEqual([
      { method: 'POST', path: '/api/groups', reason: 'read-only', why: 'this browser is read-only', onOpen: true }, // nothing had acted on the page: on open
      { method: 'POST', path: '/api/trpc/feedback.submit', reason: 'denied', why: 'feedback.submit emails the product team', onOpen: true },
    ]);
    expect(obs.console.some((c) => c.text.includes('hoike-blocked'))).toBe(false);
    // A step that sends nothing refused reports nothing.
    await driver.beginObservation!();
    await call('/api/groups', 'GET');
    expect((await driver.endObservation!()).blockedWrites).toBeUndefined();
  }, 90_000);

  it('a scoped page refuses only the deny list, by procedure or by path, until a step lifts it (opt-in)', async () => {
    // The guard's settings are fixed when the browser starts and cannot be changed from the page: a scoped browser is a browser started scoped.
    const scopedSession = `${session}-sc`;
    const scoped = createAgentBrowserDriver(scopedSession, { ...bin, requestGuard: spec({ blockUnsafe: false }) });
    const probeScoped = new AgentBrowserCli({ session: scopedSession, ...bin });
    const callScoped = async (path: string, method: string): Promise<string> =>
      (await probeScoped.run<{ result: string }>(['eval', `fetch(${JSON.stringify(path)}, { method: ${JSON.stringify(method)} }).then((r) => 'ok ' + r.status).catch((e) => 'blocked: ' + e.message)`])).result;
    try {
      await scoped.open(`${base}/`);
      expect(await scoped.guardRequests!(spec({ blockUnsafe: false }))).toEqual({ applied: true });
      expect(await scoped.guardRequests!(spec({ blockUnsafe: true }))).toEqual({ applied: false }); // other settings are not the installed ones, and the installed ones stay
      expect(await callScoped('/api/groups', 'POST')).toBe('ok 200');
      expect(await callScoped('/api/trpc/member.submitRsvp,feedback.submit?batch=1', 'POST')).toMatch(/^blocked: .*emails the product team/);
      expect(await callScoped('/api/pray/why', 'POST')).toMatch(/^blocked: .*paid model call/);
      await scoped.setDeniedAllowed!(true);
      expect(await callScoped('/api/trpc/feedback.submit', 'POST')).toBe('ok 200');
      await scoped.setDeniedAllowed!(false);
      expect(await callScoped('/api/trpc/feedback.submit', 'POST')).toMatch(/^blocked/);
    } finally {
      await closeBrowser(scoped, { session: scopedSession });
    }
  }, 90_000);

  it('a page script cannot undo the guard by name, and an agent cannot reach addinitscript through raw (opt-in)', async () => {
    await driver.open(`${base}/`);
    expect(await evalJs<string>('(() => { try { window.__hoikeGuard = null; delete window.__hoikeGuard; } catch (e) {} return typeof window.__hoikeGuard; })()')).toBe('object');
    await expect(driver.raw!(['addinitscript', '1'])).rejects.toThrow(/not available through raw/);
  }, 60_000);
});
