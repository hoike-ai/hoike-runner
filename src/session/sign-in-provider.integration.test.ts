import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { CONTRACT_VERSION, type Job } from '../contract/index.js';
import { blockedCallsIn } from '../contract/sign-in-calls.js';
import { DEFAULT_RUNNER_SETTINGS, readOnlyRules } from '../contract/safety.js';
import { createAgentBrowserDriver } from '../medium/browser/agent-browser-driver.js';
import { AB_BIN, closeBrowser, privateAgentBrowserEnv } from '../medium/browser/real-chrome.testkit.js';
import { SIGN_IN_COOKIE } from '../medium/browser/request-guard.js';
import { storeFor } from '../secrets/test-kit.js';
import { openSessionBrowser, type SessionDriverFactory } from './browser.js';

// Opt-in, like sign-in.integration.test.ts: signing in through an identity provider in a real Chrome. The app is `localhost`, the provider is 127.0.0.1. The provider's page sends
// requests to itself before anyone types, as Okta's does; the app hears nothing until a value was typed, then one write for each and one for the page the sign-in comes back
// to. The calls a person said are part of signing in pass all through it: Auth.js starts at a provider with one, and a an identity provider behind the app's own address is made of them.
//   HOIKE_AB_BIN=/path/to/agent-browser pnpm vitest run src/session/sign-in-provider.integration.test.ts

const PASSWORD = 'correct-horse/9 &c';
const post = (url: string, then = ''): string => `await fetch('${url}',{method:'POST'});${then}`;

describe.skipIf(!AB_BIN)('signing in through a provider, in a real browser', () => {
  const priv = privateAgentBrowserEnv();
  const made: Array<{ session: string; driver: ReturnType<typeof createAgentBrowserDriver> }> = [];
  /** Every POST, as `app /path` or `provider /path`; and every cookie header the app was sent last. */
  let posts: string[] = [];
  let cookies = '';
  let server: http.Server;
  let app = '';
  let provider = '';
  beforeEach(() => { posts = []; cookies = ''; });
  beforeAll(async () => {
    server = http.createServer((req, res) => {
      const { pathname: path, searchParams } = new URL(req.url ?? '/', 'http://x');
      const at = (req.headers.host ?? '').startsWith('localhost') ? 'app' : 'provider';
      if (at === 'app') cookies = req.headers.cookie ?? '';
      if (req.method === 'POST') {
        posts.push(`${at} ${path}`);
        req.resume();
        // Auth.js: a POST to the app says where the provider is. Proxied an identity provider: every call of its form is a POST to the app's own host.
        if (path.startsWith('/api/auth/signin/')) return void res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ url: `${provider}/login?next=${encodeURIComponent(`${app}/callback`)}` }));
        if (path.endsWith('/attempt_first_factor')) return void res.writeHead(200, { 'set-cookie': 'sid=1; Path=/' }).end('{}');
        // The three pages of a sign-in on the app itself: each is a form that posts.
        if (path === '/three/user') return void res.writeHead(303, { location: '/three/password' }).end();
        if (path === '/three/password') return void res.writeHead(303, { location: '/callback' }).end();
        // `/form` is where a provider's own page posts a form to the app; it answers with the app's front page.
        if (path === '/form') res.writeHead(303, { 'set-cookie': 'sid=1; Path=/', location: '/' }).end();
        else res.writeHead(200, path === '/session' ? { 'set-cookie': 'sid=1; Path=/' } : {}).end('{}');
        return;
      }
      const page = (body: string): void => { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(`<!doctype html><title>x</title><main>${body}</main>`); };
      const next = searchParams.get('next') ?? '';
      if (path === '/login') {
        // The form is there only once the page has spoken to its own server.
        return page(`<h1>Provider</h1><div id="f"></div><script>(async()=>{${post('/introspect')}document.getElementById('f').innerHTML='<label>Password <input id="p" type="password"></label><button id="b">Sign in</button>';document.getElementById('b').onclick=async()=>{${post('/authenticate', `location.href=${JSON.stringify(next)}`)}};})()</script>`);
      }
      if (path === '/authjs') return page(`<h1>Welcome</h1><button id="go">Continue with your company</button><script>document.getElementById('go').onclick=async()=>{const r=await fetch('/api/auth/signin/company',{method:'POST'});location.href=(await r.json()).url}</script>`);
      if (path === '/proxied-auth') return page(`<div id="f">Loading</div><script>(async()=>{${post('/__clerk/v1/client')}document.getElementById('f').innerHTML='<label>Password <input id="p" type="password"></label><button id="b">Sign in</button>';document.getElementById('b').onclick=async()=>{${post('/__clerk/v1/client/sign_ins')}${post('/__clerk/v1/client/sign_ins/sia_1/attempt_first_factor')}${post('/__clerk/v1/client/touch', "location.href='/'")}}})()</script>`);
      if (path === '/three/start') return page('<h1>Who</h1><form method="post" action="/three/user"><label>User name <input name="u"></label><button>Next</button></form>');
      if (path === '/three/password') return page('<h1>Welcome back</h1><form method="post" action="/three/password"><label>Password <input name="p" type="password"></label><button>Sign in</button></form>');
      if (path === '/post-back') return page(`<h1>One moment</h1><form method="post" action="${app}/form"><input type="hidden" name="code" value="1"></form><script>document.forms[0].submit()</script>`);
      if (path === '/callback') return page(`<h1>Signing you in</h1><script>(async()=>{${post('/session', "location.href='/'")}})()</script>`);
      if (path === '/greedy') return page(`<h1>Signing you in</h1><script>(async()=>{${post('/one')}${post('/two')}${post('/three')}${post('/session', "location.href='/'")}})()</script>`);
      if (path === '/own-login') return page(`<h1>Sign in</h1><button onclick="fetch('/delete',{method:'POST'}).catch(()=>{})">Delete everything</button><a href="${provider}/login?next=${encodeURIComponent(`${app}/callback`)}">Continue</a>`);
      page((req.headers.cookie ?? '').includes('sid=1') ? `<h1>Hello</h1><script>fetch('/late',{method:'POST'}).catch(()=>{})</script>` : '<h1>Who are you?</h1>');
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const port = String((server.address() as AddressInfo).port);
    app = `http://localhost:${port}`;
    provider = `http://127.0.0.1:${port}`;
  });
  afterAll(async () => {
    for (const m of made) await closeBrowser(m.driver, { session: m.session, dir: priv.dir });
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
    priv.cleanup();
  }, 60_000);

  const signIn = async (first: unknown[], calls?: string[]): Promise<string> => {
    const createDriver: SessionDriverFactory = (session, o) => { const driver = createAgentBrowserDriver(session, { binary: AB_BIN!, env: o.env, initScript: o.initScript }); made.push({ session, driver }); return driver; };
    const job = {
      contract: CONTRACT_VERSION, jobId: 'job_1', leaseId: 'lease_1', kind: 'journey', capture: 'light', maxSeconds: 100, secrets: ['password', 'username'],
      target: { product: { id: 'books' }, environment: { id: 'e', name: 'staging' }, baseUrl: `${app}/`, baseUrls: { web: `${app}/` }, allowedOrigins: [app], refusedHosts: [] },
      signIn: { how: 'recipe', role: 'member', origins: [provider], ...(calls !== undefined ? { calls } : {}), doneWhen: [{ kind: 'text', contains: 'Hello' }],
        steps: [...first, { event: { kind: 'fill', payload: '{{secret.password}}' }, targetName: 'Password' }, { event: { kind: 'click' }, targetName: 'Sign in', locator: { role: 'button' } }] },
      safety: { writes: 'none', rules: readOnlyRules([app]) }, browser: { device: 'Desktop' },
      work: { journeyId: 'j', name: 'Look', role: 'member', window: {}, templates: { tag: 'hk000001' }, checks: [], pictures: [], steps: [] },
    } as unknown as Job;
    try {
      const b = await openSessionBrowser(job, { settings: DEFAULT_RUNNER_SETTINGS, env: priv.env, createDriver, secrets: storeFor([app, provider], { password: PASSWORD, username: 'member@books.test' }), secretsFromHoike: true }, () => undefined);
      await b.driver.open(`${app}/`); // signed in, and reading only
      await new Promise((r) => setTimeout(r, 700));
      return 'signed in';
    } catch (err) { return (err as Error).message; }
  };
  const login = (next: string) => ({ event: { kind: 'navigate', payload: `${provider}/login?next=${encodeURIComponent(next)}` } });
  const heard = (by: string): string[] => posts.filter((p) => p.startsWith(by)).map((p) => p.split(' ')[1]!);

  it('a provider that sends to itself before anyone types signs in, and a callback page finishes with its own POST to the app', async () => {
    expect(await signIn([login(`${app}/callback`)])).toBe('signed in');
    expect(heard('provider')).toEqual(['/introspect', '/authenticate']);
    expect(heard('app')).toEqual(['/session']); // never `/late`, which the front page sends once signed in
    expect(cookies).toContain('sid=1');
    expect(cookies).not.toContain(SIGN_IN_COOKIE);
  }, 100_000);

  it('a provider whose last page posts a form to the app signs in', async () => {
    expect(await signIn([login('/post-back')])).toBe('signed in');
    expect(heard('app')).toEqual(['/form']);
  }, 100_000);

  it('a click that writes on the app before anything is typed is stopped, though the sign-in then works', async () => {
    expect(await signIn([{ event: { kind: 'navigate', payload: '/own-login' } }, { event: { kind: 'click' }, targetName: 'Delete everything' }, { event: { kind: 'click' }, targetName: 'Continue' }])).toBe('signed in');
    expect(heard('app')).toEqual(['/session']);
  }, 100_000);

  const goTo = (payload: string) => ({ event: { kind: 'navigate', payload } });
  const click = (targetName: string) => ({ event: { kind: 'click' }, targetName, locator: { role: 'button' } });

  it('Auth.js starts with a POST to the app: it is stopped and named, and passes once a person listed it', async () => {
    const steps = [goTo('/authjs'), click('Continue with your company')];
    const why = await signIn(steps);
    expect(why).toContain('`POST /api/auth/signin/company`');
    expect(blockedCallsIn(why)).toEqual(['POST /api/auth/signin/company']);
    expect(posts).toEqual([]);
    expect(await signIn(steps, ['POST /api/auth/signin/:provider'])).toBe('signed in');
    expect(heard('app')).toEqual(['/api/auth/signin/company', '/session']); // `/late` still never
  }, 160_000);

  it('a an identity provider on the app’s own host signs in once its calls are listed: before typing, after it, and not counted', async () => {
    const why = await signIn([goTo('/proxied-auth')]);
    expect(blockedCallsIn(why)).toEqual(['POST /__clerk/v1/client']);
    expect(posts).toEqual([]);
    expect(await signIn([goTo('/proxied-auth')], ['POST /__clerk/v1/client', 'POST /__clerk/v1/client/sign_ins', 'POST /__clerk/v1/client/sign_ins/:id/attempt_first_factor', 'POST /__clerk/v1/client/touch'])).toBe('signed in');
    expect(heard('app')).toEqual(['/__clerk/v1/client', '/__clerk/v1/client/sign_ins', '/__clerk/v1/client/sign_ins/sia_1/attempt_first_factor', '/__clerk/v1/client/touch']);
    expect(cookies).not.toContain(SIGN_IN_COOKIE);
  }, 160_000);

  it('a sign-in of three pages on the app sends three: one for each value typed, and one for the page it comes back to', async () => {
    const user = { event: { kind: 'fill', payload: '{{secret.username}}' }, targetName: 'User name' };
    expect(await signIn([goTo('/three/start'), user, click('Next')])).toBe('signed in');
    expect(heard('app')).toEqual(['/three/user', '/three/password', '/session']);
  }, 100_000);

  it('a listed call passes only while signing in, and lists nothing else', async () => {
    expect(await signIn([login(`${app}/callback`)], ['POST /late'])).toBe('signed in');
    expect(heard('app')).toEqual(['/session']);
  }, 100_000);

  it('the app hears one write for the value typed and one more, and the next is named', async () => {
    const why = await signIn([login(`${app}/greedy`)]);
    expect(why).toContain('nothing shows that they worked');
    expect(blockedCallsIn(why)).toEqual(['POST /three']);
    expect(heard('app')).toEqual(['/one', '/two']);
  }, 100_000);
});
