import http from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CONTRACT_VERSION, type Job } from '../contract/index.js';
import { readOnlyRules } from '../contract/safety.js';
import { createAgentBrowserDriver } from '../medium/browser/agent-browser-driver.js';
import { AB_BIN, closeBrowser, privateAgentBrowserEnv } from '../medium/browser/real-chrome.testkit.js';
import { savedSessionsIn, type SavedSessions } from '../secrets/saved-sessions.js';
import { storeFor } from '../secrets/test-kit.js';
import { DEFAULT_RUNNER_SETTINGS } from '../contract/safety.js';
import { openSessionBrowser, type SessionDriverFactory } from './browser.js';

// Opt-in: the recipe of a role, on the devices a journey may name, against a sign-in form whose button is on the screen, partly
// on it (640 px on a phone) or below it, on a page that scrolls smoothly.
//   HOIKE_AB_BIN=/path/to/agent-browser pnpm vitest run src/session/phone-sign-in.integration.test.ts

const PASSWORD = 'correct-horse/9 &c';

describe.skipIf(!AB_BIN)('signing in on a phone, in a real browser', () => {
  const priv = privateAgentBrowserEnv();
  const made: Array<{ session: string; driver: ReturnType<typeof createAgentBrowserDriver> }> = [];
  let server: http.Server;
  let origin = '';
  const seen: string[] = [];
  beforeAll(async () => {
    server = http.createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://x');
      seen.push(`${req.method ?? ''} ${url.pathname}`);
      if (req.method === 'POST') { res.writeHead(303, { location: '/dashboard', 'set-cookie': 'sid=1; Path=/' }).end(); return; }
      const inside = (req.headers.cookie ?? '').includes('sid=1');
      if (url.pathname === '/dashboard' && !inside) { res.writeHead(303, { location: '/sign-in' }).end(); return; }
      const gap = Number(url.searchParams.get('gap') ?? 0);
      // A sheet over the whole window, as a cookie notice is.
      const cover = url.searchParams.has('covered') ? '<div style="position:fixed;inset:0;background:#fffc">We use cookies</div>' : '';
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(`<!doctype html><title>Books</title><meta name="viewport" content="width=device-width, initial-scale=1"><style>html{scroll-behavior:smooth}button{height:120px}</style><main>${url.pathname === '/dashboard' ? '<h1>Dashboard</h1>'
        : `<h1>Sign in</h1><form method="post" action="/session"><label>Password <input name="p" type="password"></label><div style="height:${String(gap)}px"></div><button>Continue</button></form>${cover}`}</main>`);
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    origin = `http://localhost:${String((server.address() as AddressInfo).port)}`;
  });
  afterAll(async () => {
    await Promise.all(made.map((m) => closeBrowser(m.driver, { session: m.session, dir: priv.dir })));
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
    priv.cleanup();
  }, 60_000);

  const signIn = async (device: unknown, gap: number, savedSessions?: SavedSessions, more = ''): Promise<number> => {
    const createDriver: SessionDriverFactory = (session, o) => {
      const driver = createAgentBrowserDriver(session, { binary: AB_BIN!, env: o.env, initScript: o.initScript });
      made.push({ session, driver });
      return driver;
    };
    const job = {
      contract: CONTRACT_VERSION, jobId: 'job_1', leaseId: 'lease_1', kind: 'journey', capture: 'light', maxSeconds: 100, secrets: ['pw'],
      target: { product: { id: 'books' }, environment: { id: 'e', name: 'staging' }, baseUrl: `${origin}/dashboard`, baseUrls: { web: `${origin}/dashboard` }, allowedOrigins: [origin], refusedHosts: [] },
      signIn: { how: 'recipe', role: 'owner', origins: [], doneWhen: [{ kind: 'text', contains: 'Dashboard' }], steps: [
        { event: { kind: 'navigate', payload: `/sign-in?gap=${String(gap)}${more}` } }, { event: { kind: 'fill', payload: '{{secret.pw}}' }, targetName: 'Password' },
        { event: { kind: 'click' }, targetName: 'Continue', wait: { for: { kind: 'url', pattern: '/dashboard' }, timeoutMs: 8000 } },
      ] },
      safety: { writes: 'none', rules: readOnlyRules([origin]) }, browser: { device },
      work: { journeyId: 'j', name: 'Look', role: 'owner', window: {}, templates: { tag: 'hk000001' }, checks: [], pictures: [], steps: [] },
    } as unknown as Job;
    const b = await openSessionBrowser(job, { settings: DEFAULT_RUNNER_SETTINGS, env: priv.env, createDriver, secrets: storeFor([origin], { pw: PASSWORD }), keyType: 'customer', savedSessions }, () => undefined);
    await b.driver.open(`${origin}/dashboard`);
    const width = (await b.driver.viewport!())!.width;
    await b.close();
    return width;
  };

  it.concurrent.each([['Desktop', 0], ['Desktop', 900], ['iPhone 15', 0], ['iPhone 15', 640], ['iPhone 15', 9000]] as const)('%s, with the button %i px down', async (device, gap) => {
    expect(await signIn(device, gap)).toBe(device === 'Desktop' ? 1280 : 393);
  }, 60_000);

  it('a button that something covers is said to be', async () => {
    await expect(signIn('iPhone 15', 0, undefined, '&covered')).rejects.toThrow(/click on "Continue" changed nothing on the page \(iPhone 15 size in Chrome\): something on the page covers it/);
  }, 60_000);

  it('a session saved on Desktop signs a phone in, and the phone stays a phone', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'hoike-phone-'));
    try {
      const sessions = savedSessionsIn(dir);
      await signIn('Desktop', 0, sessions);
      const before = seen.filter((s) => s === 'POST /session').length;
      expect(await signIn('iPhone 15', 0, sessions)).toBe(393);
      expect(seen.filter((s) => s === 'POST /session')).toHaveLength(before);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);
});
