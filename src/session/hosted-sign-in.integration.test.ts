import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CONTRACT_VERSION, type Job } from '../contract/index.js';
import { readOnlyRules } from '../contract/safety.js';
import { createAgentBrowserDriver } from '../medium/browser/agent-browser-driver.js';
import { AB_BIN, closeBrowser, privateAgentBrowserEnv } from '../medium/browser/real-chrome.testkit.js';
import { storeFor } from '../secrets/test-kit.js';
import { DEFAULT_RUNNER_SETTINGS } from '../contract/safety.js';
import { openSessionBrowser, type SessionDriverFactory } from './browser.js';

// Opt-in, like sign-in.integration.test.ts: what Hoʻike's own runner lets out of a real Chrome while it signs in. It opens the browser directly, because a hosted job
// refuses an app on this computer.
//   HOIKE_AB_BIN=/path/to/agent-browser pnpm vitest run src/session/hosted-sign-in.integration.test.ts

const PASSWORD = 'correct-horse/9 &c';

describe.skipIf(!AB_BIN)('the hosted runner\'s sign-in, in a real browser', () => {
  const priv = privateAgentBrowserEnv();
  const made: Array<{ session: string; driver: ReturnType<typeof createAgentBrowserDriver> }> = [];
  const posts: string[] = [];
  /** What the sign-in page waits for after the click, before it sends the sign-in. */
  let checked: () => Promise<void>;
  let server: http.Server;
  let origin = '';
  beforeAll(async () => {
    server = http.createServer((req, res) => {
      const path = new URL(req.url ?? '/', 'http://x').pathname;
      if (path === '/checked') return void checked().then(() => res.writeHead(200).end());
      if (req.method === 'POST') {
        posts.push(path);
        res.writeHead(200, path === '/session' ? { 'set-cookie': 'sid=1; Path=/' } : {}).end('{}');
        return;
      }
      const inside = (req.headers.cookie ?? '').includes('sid=1');
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(`<!doctype html><title>Books</title><main>${path === '/sign-in'
        // It writes before anyone typed (`/early`), and sends the sign-in a while after the click, as a form that checks itself first does.
        ? `<h1>Sign in</h1><label>Password <input id="p" type="password"></label><button onclick="fetch('/checked').then(()=>fetch('/session',{method:'POST',body:document.getElementById('p').value})).then(()=>{location.href='/'})">Sign in</button><button onclick="fetch('/cookies',{method:'POST'}).catch(()=>{})">Accept cookies</button><script>fetch('/early',{method:'POST'}).catch(()=>{})</script>`
        : `<h1>${inside ? 'Hello' : 'Who are you?'}</h1><script>fetch('/late',{method:'POST'}).catch(()=>{})</script>`}</main>`);
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    origin = `http://localhost:${String((server.address() as AddressInfo).port)}`;
  });
  afterAll(async () => {
    for (const m of made) await closeBrowser(m.driver, { session: m.session, dir: priv.dir });
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
    priv.cleanup();
  }, 60_000);

  type Driver = ReturnType<typeof createAgentBrowserDriver>;
  const signIn = async (secretsFromHoike: boolean, wrap: (d: Driver) => Driver = (d) => d): Promise<void> => {
    posts.length = 0;
    const createDriver: SessionDriverFactory = (session, o) => {
      const driver = createAgentBrowserDriver(session, { binary: AB_BIN!, ...o });
      made.push({ session, driver });
      return wrap(driver);
    };
    const job = {
      contract: CONTRACT_VERSION, jobId: 'job_1', leaseId: 'lease_1', kind: 'journey', capture: 'light', maxSeconds: 100, secrets: ['password'],
      target: { product: { id: 'books' }, environment: { id: 'e', name: 'staging' }, baseUrl: `${origin}/`, baseUrls: { web: `${origin}/` }, allowedOrigins: [origin], refusedHosts: [] },
      signIn: {
        how: 'recipe', role: 'member', origins: [], doneWhen: [{ kind: 'text', contains: 'Hello' }],
        steps: [{ event: { kind: 'navigate', payload: '/sign-in' } }, { event: { kind: 'click' }, targetName: 'Accept cookies' }, { event: { kind: 'fill', payload: '{{secret.password}}' }, targetName: 'Password' }, { event: { kind: 'click' }, targetName: 'Sign in', locator: { role: 'button' } }],
      },
      safety: { writes: 'none', rules: readOnlyRules([origin]) }, browser: { device: 'Desktop' },
      work: { journeyId: 'j', name: 'Look', role: 'member', window: {}, templates: { tag: 'hk000001' }, checks: [], steps: [] },
    } as unknown as Job;
    const browser = await openSessionBrowser(job, {
      settings: DEFAULT_RUNNER_SETTINGS, env: priv.env, createDriver, secrets: storeFor([origin], { password: PASSWORD }), secretsFromHoike,
    }, () => undefined);
    await browser.driver.open(`${origin}/`); // signed in, and reading only
    await new Promise((r) => setTimeout(r, 1_000));
  };
  const runners = [['Hoʻike’s own runner', true], ['a customer’s runner', false]] as const;

  it.each(runners)('only the sign-in\'s own request leaves, even when it is sent after the click: %s', async (_name, secretsFromHoike) => {
    checked = () => new Promise((r) => setTimeout(r, 900));
    await signIn(secretsFromHoike);
    expect(posts).toEqual(['/session']);
  }, 120_000);

  // What a busy computer does by chance: the page is read on the sign-in page, and by the time it is told that what waits may go, the browser is on the page the sign-in came back to.
  it.each(runners)('a page the sign-in comes back to between a look at the page and what is let go sends nothing: %s', async (_name, secretsFromHoike) => {
    let moved = 0;
    let go = (): void => undefined;
    const looked = new Promise<void>((r) => { go = r; });
    checked = () => looked; // the page can't have moved on before the runner has looked at it
    await signIn(secretsFromHoike, (d) => {
      const batch = d.reviewBatch.bind(d);
      d.reviewBatch = async (...args) => {
        if (moved === 0 && args[0].some((c) => c.kind === 'eval' && c.script.includes('g.release('))) {
          const landed = async (): Promise<boolean> => { const [a] = await batch([{ kind: 'eval', script: 'location.pathname === "/" && document.readyState === "complete"' }]); return a?.ok === true && a.value === true; };
          go();
          while (!await landed());
          moved++;
        }
        return batch(...args);
      };
      return d;
    });
    expect(moved).toBe(1);
    expect(posts).toEqual(['/session']);
  }, 120_000);
});
