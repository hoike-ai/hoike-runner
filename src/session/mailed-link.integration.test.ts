import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { JobEvent, SessionAnswer } from '../contract/index.js';
import type { InboxWant } from '../control/step-schema.js';
import { createAgentBrowserDriver } from '../medium/browser/agent-browser-driver.js';
import { AB_BIN, closeBrowser, privateAgentBrowserEnv } from '../medium/browser/real-chrome.testkit.js';
import { secretStoreOf } from '../secrets/store.js';
import { storeFor } from '../secrets/test-kit.js';
import { makeExecutor } from '../serve/execute.js';
import type { JobRun } from '../serve/serve.js';
import type { SessionDriverFactory } from './browser.js';
import { SessionService } from './service.js';
import { done, send, sessionJob } from './session.testkit.js';

// Opt-in: a mailed link in a real Chrome. Whoever holds its ticket has the account, so nothing that is said or kept holds one, however short it is, and once it was opened no script runs in
// that browser: its history keeps the ticket. In a live session that signed in no link is opened at all, as no code is typed.
//   HOIKE_AB_BIN=<agent-browser 0.45.1> npx vitest run src/session/mailed-link.integration.test.ts

const LINKS = [
  ['/reset?ticket=tk_0123456789abcdef', '/reset', ['tk_0123456789abcdef']],
  ['/verify/482913', '/verify', ['482913']],
  ['/invite/x7k2pq', '/invite', ['x7k2pq']],
  ['/magic/abcdefghijklmnop', '/magic', ['abcdefghijklmnop']],
  ['/r?t=abc1234&next=dashboard', '/r', ['abc1234']],
  ['/r?t=a7x', '/r', ['a7x']],
  ['/tk0123456789abcdef', undefined, ['tk0123456789abcdef']],
  ['/3f9a8b7c6d5e4f3a2b1c0d9e', undefined, ['3f9a8b7c6d5e4f3a2b1c0d9e']],
] as const;
const asking = (path: string | undefined): string => (path === undefined ? '{{inbox.link}}' : `{{inbox.link:${path}}}`);

describe.skipIf(!AB_BIN)('a mailed link', () => {
  const priv = privateAgentBrowserEnv();
  const made: Array<{ session: string; driver: ReturnType<typeof createAgentBrowserDriver> }> = [];
  const createDriver: SessionDriverFactory = (session, o) => {
    const driver = createAgentBrowserDriver(session, { binary: AB_BIN!, env: o.env, initScript: o.initScript, ...(o.signInKey !== undefined ? { signInKey: o.signInKey } : {}) });
    made.push({ session, driver });
    return driver;
  };
  let server: http.Server;
  let origin = '';
  let link = '';
  const asked: InboxWant[] = [];
  const mail = async (want: InboxWant): Promise<string> => { asked.push(want); return link; };

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      const path = (req.url ?? '/').split('?')[0]!;
      if (req.method === 'POST' && path === '/login') return void res.writeHead(303, { location: '/', 'set-cookie': 'sid=1; Path=/' }).end();
      res.writeHead(200, { 'content-type': 'text/html' }).end(`<!doctype html><title>Books</title><main>${path === '/login'
        ? '<form method="post"><label>Email <input name="email"></label><label>Password <input name="password" type="password"></label><button>Sign in</button></form>'
        : `<h1>Hello owner</h1><p>Choose a new password</p><a href="${(req.url ?? '').replace(/"/g, '')}">again</a><a href="/done">Finish</a><a href="/teams2">Next</a>`}</main>`);
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    origin = `http://localhost:${String((server.address() as AddressInfo).port)}`;
  });
  afterEach(() => { asked.length = 0; });
  afterAll(async () => {
    for (const m of made) await closeBrowser(m.driver, { session: m.session, dir: priv.dir });
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
    priv.cleanup();
  }, 60_000);

  /** The events of a journey of these steps. */
  const journey = async (steps: object[]): Promise<JobEvent[]> => {
    const execute = makeExecutor({ keyType: 'customer', env: priv.env, secrets: secretStoreOf({}), createDriver, version: '1.0.0', log: () => undefined } as never);
    const events: JobEvent[] = [];
    const job = sessionJob(origin, (j) => {
      j['kind'] = 'journey';
      j['capture'] = 'full';
      j['work'] = { journeyId: 'j', name: 'j', role: 'anonymous', templates: { tag: 'hk000001' }, checks: [], steps: steps.map((s, i) => ({ id: `s${String(i + 1)}`, ...s })), window: {} };
    });
    await execute(job as never, { emit: async (e: JobEvent) => { events.push(e); }, mail, signal: new AbortController().signal, lost: false } as unknown as JobRun);
    return events;
  };
  const stepsOf = (events: JobEvent[]) => events.filter((e) => e.type === 'step') as Array<{ status: string; reason?: string }>;
  const script = (payload: string) => ({ event: { kind: 'script', payload } });

  it('can’t be read back from the browser’s history or as the page’s referrer, once the journey has gone on', async () => {
    link = `${origin}/reset?ticket=tk0123456789abcdef`;
    for (const reads of ['navigation.entries().map((e) => e.url).join("|")', 'document.referrer']) {
      const events = await journey([{ event: { kind: 'navigate', payload: '{{inbox.link:/reset}}' } }, { event: { kind: 'click' }, targetName: 'Finish' }, script(`document.querySelector("h1").textContent = [...${reads}].join(" ")`)]);
      const steps = stepsOf(events);
      expect(steps.map((s) => s.status), JSON.stringify(events).slice(0, 2_000)).toEqual(['pass', 'pass', 'fail']);
      expect(JSON.stringify(steps[2])).toContain('a mailed link was opened in this browser');
      expect(JSON.stringify(events)).not.toContain('t k 0 1 2 3');
    }
  }, 120_000);

  it('isn’t opened once a script ran in the browser: one left in a second tab would read the whole ticket', async () => {
    link = `${origin}/reset?ticket=tk0123456789abcdef`;
    // Each tab keeps looking at the other's address, and writes it on its own page.
    const watch = `const look = (from, to) => from.setInterval(() => { try { if (to.location.href.includes('ticket')) from.document.querySelector('h1').textContent = [...to.location.href].join(' '); } catch {} }, 50);
      const other = window.open('/done'); await new Promise((r) => { other.onload = r; setTimeout(r, 2000); }); look(other, window); look(window, other);`;
    const events = await journey([script(`(async () => { ${watch} })()`), { event: { kind: 'navigate', payload: '{{inbox.link:/reset}}' } }]);
    const steps = stepsOf(events);
    expect(steps.map((s) => s.status), JSON.stringify(events).slice(0, 2_000)).toEqual(['pass', 'fail']);
    expect(JSON.stringify(steps[1])).toContain('the mailed link was not opened: a script or a raw command ran in this browser');
    expect(asked).toEqual([]);
    expect(JSON.stringify(events)).not.toContain('t k 0 1 2 3');
  }, 120_000);

  it('that says where to go next leaves that page’s address readable: a check of it passes after the click, and a step can go there', async () => {
    link = `${origin}/reset?ticket=tk0123456789abcdef&next=/teams2`;
    const at = [{ kind: 'url', contains: '/teams2' }];
    const events = await journey([{ event: { kind: 'navigate', payload: '{{inbox.link:/reset}}' } }, { event: { kind: 'click' }, targetName: 'Next', checks: at }, { event: { kind: 'navigate', payload: '/teams2' }, checks: at }]);
    expect(stepsOf(events).map((s) => s.status), JSON.stringify(events).slice(0, 4_000)).toEqual(['pass', 'pass', 'pass']);
    expect(JSON.stringify(events)).not.toContain('tk0123456789abcdef');
  }, 120_000);

  it('once opened, can’t be guessed at by waiting for an address', async () => {
    link = `${origin}/reset?ticket=tk0123456789abcdef`;
    const events = await journey([{ event: { kind: 'navigate', payload: '{{inbox.link:/reset}}' } }, { event: { kind: 'raw', payload: ['wait', '--url', '**ticket=tk0*'] } }]);
    const steps = stepsOf(events);
    expect(steps.map((s) => s.status), JSON.stringify(events).slice(0, 2_000)).toEqual(['pass', 'fail']);
    expect(JSON.stringify(steps[1])).toContain('a mailed link was opened in this browser');
  }, 120_000);

  it('is opened by a journey, and no ticket is in any event, whatever its length', async () => {
    for (const [path, named, tickets] of LINKS) {
      link = `${origin}${path}`;
      const events = await journey([{ event: { kind: 'navigate', payload: asking(named) } }, script('[...location.href].join(" ")'), { event: { kind: 'click' }, targetName: 'Finish' }]);
      const steps = stepsOf(events);
      expect(steps[0], JSON.stringify(events).slice(0, 2_000)).toMatchObject({ status: 'pass' });
      expect(JSON.stringify(steps[1])).toContain('a mailed link was opened in this browser');
      const said = JSON.stringify(events);
      for (const t of tickets) {
        expect(said, path).not.toContain(t);
        expect(said, path).not.toContain([...t].join(' '));
      }
    }
  }, 180_000);

  it('is refused in a live session once the sign-in is over, before any mail is asked for', async () => {
    const s = new SessionService({ keyType: 'customer', env: priv.env, secrets: storeFor([origin], { owner_email: 'owner@books.test', owner_password: 'correct-horse-9' }), createDriver });
    try {
      const fill = (targetName: string, payload: string) => ({ event: { kind: 'fill', payload }, targetName });
      const held = await s.hold(sessionJob(origin, (j) => {
        j['signIn'] = { how: 'recipe', role: 'owner', origins: [], doneWhen: [{ kind: 'text', contains: 'Hello owner' }], steps: [{ event: { kind: 'navigate', payload: '/login' } }, fill('Email', '{{secret.owner_email}}'), fill('Password', '{{secret.owner_password}}'), { event: { kind: 'click' }, targetName: 'Sign in', locator: { role: 'button' } }] };
        j['secrets'] = ['owner_email', 'owner_password'];
        (j['work'] as Record<string, unknown>)['role'] = 'owner';
      }), mail);
      if (!held.ok) throw new Error(held.message);
      await done(s, 'open');
      link = `${origin}${LINKS[0][0]}`;
      const answer = await send(s, 'execute', { steps: [{ event: { kind: 'navigate', payload: '{{inbox.link}}' } }] }) as SessionAnswer & { outcomes: Array<{ status: string; reason?: string }> };
      expect(answer.outcomes[0]).toMatchObject({ status: 'fail', reason: expect.stringMatching(/the mailed link was not opened: in a live session .* the sign-in is over/) });
      expect(asked).toEqual([]);
      // No link was opened, so a script runs as ever.
      const script = await send(s, 'execute', { steps: [{ event: { kind: 'script', payload: 'document.title' } }] }) as typeof answer;
      expect(script.outcomes[0]).toMatchObject({ status: 'pass' });
    } finally { await s.shutdown(); }
  }, 120_000);
});
