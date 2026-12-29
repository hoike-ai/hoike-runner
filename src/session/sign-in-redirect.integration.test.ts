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
//   HOIKE_AB_BIN=/path/to/agent-browser pnpm vitest run src/session/sign-in-redirect.integration.test.ts

const PASSWORD = 'correct-horse/9 &c';

describe.skipIf(!AB_BIN)('the hosted runner\'s sign-in, in a real browser', () => {
  const priv = privateAgentBrowserEnv();
  const made: Array<{ session: string; driver: ReturnType<typeof createAgentBrowserDriver> }> = [];
  const posts: string[] = [];
  const seen: string[] = [];
  const bodies: string[] = [];
  let server: http.Server;
  let origin = '';
  beforeAll(async () => {
    server = http.createServer((req, res) => {
      const path = new URL(req.url ?? '/', 'http://x').pathname;
      if (req.method === 'POST') {
        let b = ''; req.on('data', (c) => { b += c; }); req.on('end', () => bodies.push(`${req.headers.host} ${b}`));
        posts.push(path);
        res.writeHead(200, path === '/session' ? { 'set-cookie': 'sid=1; Path=/' } : {}).end('{}');
        return;
      }
      seen.push(`${req.method} ${req.headers.host} ${path}`);
      if (path === '/sign-in' && (req.headers.host ?? '').startsWith('localhost')) { res.writeHead(302, { location: `http://127.0.0.1:${(req.headers.host ?? '').split(':')[1]}/sign-in` }).end(); return; }
      const inside = (req.headers.cookie ?? '').includes('sid=1');
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(`<!doctype html><title>Books</title><main>${path === '/sign-in'
        // It writes before anyone typed (`/early`), and sends the sign-in a while after the click, as a form that checks itself first does.
        ? `<h1>Sign in</h1><label>Password <input id="p" type="password"></label><button onclick="setTimeout(async()=>{await fetch('/session',{method:'POST',body:document.getElementById('p').value});location.href='/'},900)">Sign in</button><button onclick="fetch('/cookies',{method:'POST'}).catch(()=>{})">Accept cookies</button><script>fetch('/early',{method:'POST'}).catch(()=>{})</script>`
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

  it.each([[true], [false]])('a sign-in sent on to a site nobody confirmed types nothing there; hosted=%s', async (hosted) => {
    const createDriver: SessionDriverFactory = (session, o) => {
      const driver = createAgentBrowserDriver(session, { binary: AB_BIN!, env: o.env, initScript: o.initScript });
      made.push({ session, driver });
      return driver;
    };
    const job = {
      contract: CONTRACT_VERSION, jobId: 'job_1', leaseId: 'lease_1', kind: 'journey', capture: 'light', maxSeconds: 100, secrets: ['password'],
      target: { product: { id: 'books' }, environment: { id: 'e', name: 'staging' }, baseUrl: `${origin}/`, baseUrls: { web: `${origin}/` }, allowedOrigins: [origin, origin.replace('localhost', '127.0.0.1')], refusedHosts: [] },
      signIn: {
        how: 'recipe', role: 'member', origins: [], doneWhen: [{ kind: 'text', contains: 'Hello' }],
        steps: [{ event: { kind: 'navigate', payload: '/sign-in' } }, { event: { kind: 'click' }, targetName: 'Accept cookies' }, { event: { kind: 'fill', payload: '{{secret.password}}' }, targetName: 'Password' }, { event: { kind: 'click' }, targetName: 'Sign in', locator: { role: 'button' } }],
      },
      safety: { writes: 'none', rules: readOnlyRules([origin, origin.replace('localhost', '127.0.0.1')]) }, browser: { device: 'Desktop' },
      work: { journeyId: 'j', name: 'Look', role: 'member', window: {}, templates: { tag: 'hk000001' }, checks: [], pictures: [], steps: [] },
    } as unknown as Job;
    const out = await openSessionBrowser(job, {
      settings: DEFAULT_RUNNER_SETTINGS, env: priv.env, createDriver, secrets: storeFor([origin], { password: PASSWORD }), secretsFromHoike: hosted,
    }, () => undefined).then(() => 'signed in', (e: Error) => e.message);
    expect(seen.some((x) => x.includes('127.0.0.1') && x.includes('/sign-in'))).toBe(true); // the redirect was followed
    expect(out).not.toBe('signed in');
    expect(JSON.stringify(bodies)).not.toContain('correct-horse');
  }, 120_000);
});
