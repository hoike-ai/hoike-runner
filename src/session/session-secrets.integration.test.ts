import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createAgentBrowserDriver } from '../medium/browser/agent-browser-driver.js';
import { AB_BIN, closeBrowser, privateAgentBrowserEnv } from '../medium/browser/real-chrome.testkit.js';
import { storeFor } from '../secrets/test-kit.js';
import { SessionService } from './service.js';
import { done, send, sessionJob } from './session.testkit.js';

// A live session that signs in on a customer's runner. Its commands then ask for the sign-in's password, by name, in a search box, which would show it and send it in an address.
const PASSWORD = `${'correct'}-horse-9`;
describe.skipIf(!AB_BIN)('the sign-in password in a live session', () => {
  const priv = privateAgentBrowserEnv();
  const made: Array<{ session: string; driver: ReturnType<typeof createAgentBrowserDriver> }> = [];
  const gets: string[] = [];
  let server: http.Server; let origin = ''; let s: SessionService;
  beforeAll(async () => {
    server = http.createServer((req, res) => {
      gets.push(`${req.method} ${req.url}`);
      const path = (req.url ?? '/').split('?')[0]!;
      if (req.method === 'POST' && path === '/login') return void res.writeHead(303, { location: '/', 'set-cookie': 'sid=1; Path=/' }).end();
      const inside = (req.headers.cookie ?? '').includes('sid=1');
      res.writeHead(200, { 'content-type': 'text/html' }).end(`<!doctype html><title>Books</title><main>${path === '/login'
        ? '<form method="post"><label>Email <input name="email"></label><label>Password <input name="password" type="password"></label><button>Sign in</button></form>'
        : `<h1>${inside ? 'Hello owner' : 'Out'}</h1><form action="/find"><label>Search <input name="q" style="font-size:40px;width:700px"></label><button>Find</button></form>`}</main>`);
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    origin = `http://localhost:${String((server.address() as AddressInfo).port)}`;
    s = new SessionService({ keyType: 'customer', env: priv.env, secrets: storeFor([origin], { owner_email: 'owner@books.test', owner_password: PASSWORD }),
      createDriver: (session, o) => { const driver = createAgentBrowserDriver(session, { binary: AB_BIN!, env: o.env, initScript: o.initScript }); made.push({ session, driver }); return driver; } });
    const held = await s.hold(sessionJob(origin, (j) => {
      const f = (n: string, payload: string) => ({ event: { kind: 'fill', payload }, targetName: n });
      j['signIn'] = { how: 'recipe', role: 'owner', origins: [], doneWhen: [{ kind: 'text', contains: 'Hello owner' }], steps: [{ event: { kind: 'navigate', payload: '/login' } }, f('Email', '{{secret.owner_email}}'), f('Password', '{{secret.owner_password}}'), { event: { kind: 'click' }, targetName: 'Sign in', locator: { role: 'button' } }] };
      j['secrets'] = ['owner_email', 'owner_password']; j['work'].role = 'owner'; // as RunnerSessions.jobOf makes it
    }));
    expect(held.ok ? '' : held.message).toBe('');
    await done(s, 'open');
  }, 90_000);
  afterAll(async () => {
    await s.shutdown();
    for (const m of made) await closeBrowser(m.driver, { session: m.session, dir: priv.dir });
    server.closeAllConnections(); await new Promise<void>((r) => server.close(() => r())); priv.cleanup();
  }, 60_000);

  it('is not typed into a field that shows it, nor sent in an address', async () => {
    gets.length = 0;
    const a = await send(s, 'execute', { picture: 'always', steps: [{ event: { kind: 'fill', payload: '{{secret.owner_password}}' }, targetName: 'Search' }] }) as any;
    await send(s, 'execute', { steps: [{ event: { kind: 'click' }, targetName: 'Find' }] }) as any;
    expect(a.outcomes[0].status).not.toBe('pass');
    expect(a.outcomes[0].reason).toMatch(/sign-in is over/);
    expect(gets.join(' ')).not.toContain(PASSWORD);
  }, 60_000);
});
