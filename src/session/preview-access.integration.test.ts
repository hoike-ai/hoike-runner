import { randomBytes } from 'node:crypto';
import { execFile } from 'node:child_process';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CONTRACT_VERSION, readOnlyRules, secretForms, type Job, type JobEvent, type StepEvent } from '../contract/index.js';
import { createAgentBrowserDriver } from '../medium/browser/agent-browser-driver.js';
import { AB_BIN, closeBrowser, privateAgentBrowserEnv } from '../medium/browser/real-chrome.testkit.js';
import { savedSessionsIn } from '../secrets/saved-sessions.js';
import { secretStoreOf } from '../secrets/store.js';
import { makeExecutor } from '../serve/execute.js';
import type { SessionDriverFactory } from './browser.js';

// Opt-in: a protected preview and another site beside it, a real agent-browser and Chrome. Every request each site gets is kept with its headers.
//   HOIKE_AB_BIN=/path/to/agent-browser pnpm vitest run src/session/preview-access.integration.test.ts

const HEADER = 'x-preview-key';
const VALUE = randomBytes(16).toString('hex');
const PASSWORD = `${randomBytes(6).toString('hex')}-pw`;
const leaked = (text: string): string[] => secretForms(VALUE).filter((f) => text.includes(f));

interface Hit { path: string; headers: http.IncomingHttpHeaders }
async function site(host: string, answer: (path: string, req: http.IncomingMessage, res: http.ServerResponse) => void) {
  const hits: Hit[] = [];
  const server = http.createServer((req, res) => {
    const path = new URL(req.url ?? '/', 'http://x').pathname;
    hits.push({ path, headers: req.headers });
    answer(path, req, res);
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return { hits, origin: `http://${host}:${String((server.address() as AddressInfo).port)}`, close: async () => { server.closeAllConnections(); await new Promise<void>((r) => server.close(() => r())); } };
}
const html = (res: http.ServerResponse, body: string): void => { res.writeHead(200, { 'content-type': 'text/html' }).end(`<!doctype html><title>Books</title><main>${body}</main>`); };

describe.skipIf(!AB_BIN)('a protected preview, in a real browser', () => {
  const priv = privateAgentBrowserEnv();
  const made: Array<{ session: string; driver: ReturnType<typeof createAgentBrowserDriver> }> = [];
  const createDriver: SessionDriverFactory = (session, o) => {
    const driver = createAgentBrowserDriver(session, { binary: AB_BIN!, env: o.env, initScript: o.initScript });
    made.push({ session, driver });
    return driver;
  };
  let preview: Awaited<ReturnType<typeof site>>;
  let other: Awaited<ReturnType<typeof site>>;
  let dir: string;

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'hoike-preview-'));
    other = await site('127.0.0.1', (path, _req, res) => {
      if (path === '/frame') return html(res, '<p>framed</p>');
      res.writeHead(200, { 'content-type': 'text/plain', 'access-control-allow-origin': '*', 'access-control-allow-headers': '*' }).end('ok');
    });
    preview = await site('localhost', (path, req, res) => {
      if (req.headers[HEADER] !== VALUE) { res.writeHead(401, { 'content-type': 'text/html' }).end('<h1>Authentication Required</h1>'); return; }
      if (path === '/session') { res.writeHead(303, { location: '/', 'set-cookie': 'sid=1; HttpOnly; Path=/' }).end(); return; }
      if (path === '/sign-in') return html(res, '<h1>Sign in</h1><form method="post" action="/session"><label>Password <input name="password" type="password"></label><button>Sign in</button></form>');
      if (path === '/out') { res.writeHead(302, { location: `${other.origin}/redirected` }).end(); return; }
      if (path === '/echo') return html(res, `<h1>Asked with ${String(req.headers[HEADER])}</h1><p>${HEADER}</p>`);
      if (path.startsWith('/api/')) { res.writeHead(200, { 'content-type': 'application/json' }).end('{}'); return; }
      const signedIn = (req.headers.cookie ?? '').includes('sid=1');
      html(res, `<h1>${signedIn ? 'Hello owner' : 'Hello visitor'}</h1><img src="${other.origin}/picture"><iframe src="${other.origin}/frame"></iframe><p id="p">Loading</p>
        <script>Promise.allSettled([fetch('/api/own'), fetch('${other.origin}/fetched'), fetch('/out')]).then(() => { document.getElementById('p').textContent = 'All asked'; });</script>`);
    });
  });
  afterAll(async () => {
    for (const m of made) await closeBrowser(m.driver, { session: m.session, dir: priv.dir });
    await preview.close();
    await other.close();
    priv.cleanup();
    rmSync(dir, { recursive: true, force: true });
  }, 60_000);

  const recipe = {
    how: 'recipe', role: 'owner', origins: [], doneWhen: [{ kind: 'text', contains: 'Hello owner' }],
    steps: [
      { event: { kind: 'navigate', payload: '/sign-in' } }, { event: { kind: 'fill', payload: '{{secret.owner_password}}' }, targetName: 'Password' },
      { event: { kind: 'click' }, targetName: 'Sign in', locator: { role: 'button' } },
    ],
  };
  const jobOf = (id: string, signIn: object = { how: 'visitor', role: 'anonymous' }): Job => ({
    contract: CONTRACT_VERSION, jobId: id, leaseId: 'lease_1', kind: 'journey', capture: 'full', maxSeconds: 100, secrets: 'steps' in signIn ? ['owner_password'] : [],
    target: {
      product: { id: 'books' }, environment: { id: 'e', name: 'staging', kind: 'tested' }, baseUrl: `${preview.origin}/`, baseUrls: { web: `${preview.origin}/` }, allowedOrigins: [preview.origin], productionHosts: [],
      previewAccess: { origin: preview.origin, header: HEADER, secret: 'preview_bypass' },
    },
    signIn, safety: { writes: 'none', rules: readOnlyRules([preview.origin]) }, browser: { device: 'Desktop' },
    work: {
      journeyId: 'j', name: 'Look', role: 'steps' in signIn ? 'owner' : 'anonymous', window: {}, templates: { fixture: {}, tag: 'hk000001' }, checks: [], pictures: [], steps: [
        { id: 's1', event: { kind: 'navigate', payload: '/?again=1' }, checks: [{ kind: 'text', contains: 'All asked' }] },
        { id: 's2', event: { kind: 'navigate', payload: '/echo' }, checks: [{ kind: 'text', contains: HEADER }] },
      ],
    },
  } as unknown as Job);

  /** What every program on this computer shows of itself in the list of processes, read again and again while `work` runs. */
  async function watchingProcesses<T>(work: Promise<T>): Promise<T> {
    let going = true;
    const seen = (async () => { for (; going; await new Promise((r) => setTimeout(r, 50))) expect(leaked((await promisify(execFile)('ps', ['-axww', '-o', 'command'], { maxBuffer: 1 << 26 })).stdout)).toEqual([]); })();
    try { return await work; } finally { going = false; await seen; }
  }

  async function run(job: Job, value = VALUE) {
    const events: JobEvent[] = [];
    const pictures: string[] = [];
    const execute = makeExecutor({ keyType: 'customer', version: '1', env: priv.env, createDriver, secrets: secretStoreOf({ preview_bypass: value, owner_password: PASSWORD }), savedSessions: savedSessionsIn(join(dir, 'sessions')) });
    await watchingProcesses(execute(job, {
      signal: new AbortController().signal, lost: false, emit: async (e: JobEvent) => { events.push(e); }, keepPicture: async () => { pictures.push('kept'); return `pic_${String(pictures.length)}`; },
    } as never));
    expect(leaked(JSON.stringify(events))).toEqual([]);
    return { finished: events.at(-1) as Extract<JobEvent, { type: 'finished' }>, steps: events.filter((e): e is StepEvent => e.type === 'step'), pictures };
  }
  const elsewhere = (): string[] => other.hits.filter((h) => HEADER in h.headers || leaked(JSON.stringify(h)).length > 0).map((h) => h.path);

  it('gets the header on every request; the other site gets none, whether the page asks it, frames it or is redirected to it', async () => {
    const { finished, steps, pictures } = await run(jobOf('job_1'));
    expect(finished.status, JSON.stringify([finished, steps])).toBe('passed');
    expect(preview.hits.filter((h) => h.headers[HEADER] !== VALUE).map((h) => h.path)).toEqual([]);
    expect(new Set(preview.hits.map((h) => h.path))).toEqual(new Set([...preview.hits.map((h) => h.path), '/', '/api/own', '/out', '/echo']));
    expect(new Set(other.hits.map((h) => h.path))).toEqual(new Set([...other.hits.map((h) => h.path), '/picture', '/frame', '/fetched', '/redirected']));
    expect(elsewhere()).toEqual([]);
    // The page that repeats the header is in no picture, and in words only without the value.
    expect(steps[1]!.picture).toMatchObject({ kept: 'none', reason: expect.stringContaining('the page shows the secret') });
    expect(pictures).toHaveLength(1);
    expect(JSON.stringify(steps[1])).toContain('[redacted]');
  }, 120_000);

  it('goes on getting it through a sign-in, and when a saved session is loaded', async () => {
    preview.hits.length = 0;
    for (const id of ['job_2', 'job_3']) {
      const { finished, steps } = await run(jobOf(id, recipe));
      expect(finished.status, JSON.stringify([finished, steps])).toBe('passed');
    }
    expect(preview.hits.filter((h) => h.path === '/session')).toHaveLength(1); // the second job used the first one's session
    expect(preview.hits.filter((h) => h.headers[HEADER] !== VALUE).map((h) => h.path)).toEqual([]);
    expect(elsewhere()).toEqual([]);
  }, 120_000);

  it('with a value that is out of date, says so and runs no step', async () => {
    const { finished, steps } = await run(jobOf('job_4'), randomBytes(16).toString('hex'));
    expect(finished).toMatchObject({ status: 'error', summary: { error: 'preview_protected' } });
    expect(steps).toEqual([]);
  }, 60_000);
});
