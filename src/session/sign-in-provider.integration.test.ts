import { mkdtempSync, rmSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { CONTRACT_VERSION, type Job } from '../contract/index.js';
import { blockedCallsIn } from '../contract/sign-in-calls.js';
import { DEFAULT_RUNNER_SETTINGS, readOnlyRules } from '../contract/safety.js';
import { createAgentBrowserDriver } from '../medium/browser/agent-browser-driver.js';
import { AB_BIN, closeBrowser, privateAgentBrowserEnv } from '../medium/browser/real-chrome.testkit.js';
import { SIGN_IN_COOKIE } from '../medium/browser/request-guard.js';
import { savedSessionsIn } from '../secrets/saved-sessions.js';
import { storeFor } from '../secrets/test-kit.js';
import { openSessionBrowser, type SessionDriverFactory } from './browser.js';

// Opt-in, like sign-in.integration.test.ts: signing in through an identity provider in a real Chrome. The app is `localhost`, the provider is 127.0.0.1. The provider's page sends
// requests to itself before anyone types, as Okta's does; the app hears nothing until a value was typed, then one write for each and one for the page the sign-in comes back
// to. The calls a person said are part of signing in pass all through it: Auth.js starts at a provider with one, and a an identity provider behind the app's own address is made of them.
//   HOIKE_AB_BIN=/path/to/agent-browser pnpm vitest run src/session/sign-in-provider.integration.test.ts

const PASSWORD = 'correct-horse/9 &c';
const post = (url: string, then = ''): string => `await fetch('${url}',{method:'POST'});${then}`;

/** An id the provider gives a sign-in, as it stands in its calls. */
const ATTEMPT = 'sia_2kQ7vXw9LmN4pRt8YzB3cDf6GhJ';

describe.skipIf(!AB_BIN)('signing in through a provider, in a real browser', () => {
  const priv = privateAgentBrowserEnv();
  const made: Array<{ session: string; driver: ReturnType<typeof createAgentBrowserDriver> }> = [];
  /** Every POST, as `app /path`, `provider /path` or `other /path`; and every cookie header the app was sent last. */
  let posts: string[] = [];
  let cookies = '';
  let server: http.Server;
  let app = '';
  let provider = '';
  /** A third site, which no recipe here names. */
  let other = '';
  beforeEach(() => { posts = []; cookies = ''; });
  beforeAll(async () => {
    server = http.createServer((req, res) => {
      const { pathname: path, searchParams } = new URL(req.url ?? '/', 'http://x');
      const host = req.headers.host ?? '';
      const at = host.startsWith('localhost') ? 'app' : host.startsWith('api.') ? 'other' : 'provider';
      if (at === 'app') cookies = req.headers.cookie ?? '';
      if (req.method === 'POST') {
        posts.push(`${at} ${path}`);
        req.resume();
        // The provider, or the third site, sends what it is sent on to the app, method and body too.
        if (at !== 'app' && path.startsWith('/to-app/')) return void res.writeHead(307, { location: `${app}/${path.slice('/to-app/'.length)}`, 'access-control-allow-origin': '*' }).end();
        // The third site sends the rest on to the provider.
        if (at === 'other') return void res.writeHead(307, { location: `${provider}${path}`, 'access-control-allow-origin': '*' }).end();
        if (path === '/moved') return void res.writeHead(307, { location: `/moved-here${new URL(req.url!, 'http://x').search}` }).end();
        if (path === '/moved-here') return void res.writeHead(303, { location: searchParams.get('next')! }).end();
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
      if (path === '/elsewhere') return page(`<h1>Provider</h1><script>fetch('${other}/client',{method:'POST',mode:'no-cors'}).catch(()=>{})</script>`);
      if (path === '/post-back') return page(`<h1>One moment</h1><form method="post" action="${app}/form"><input type="hidden" name="code" value="1"></form><script>document.forms[0].submit()</script>`);
      if (path === '/callback') return page(`<h1>Signing you in</h1><script>(async()=>{${post('/session', "location.href='/'")}})()</script>`);
      if (path === '/greedy') return page(`<h1>Signing you in</h1><script>(async()=>{${post('/one')}${post('/two')}${post('/three')}${post('/session', "location.href='/'")}})()</script>`);
      if (path === '/orders') return page(`<h1>Orders</h1><script>fetch('${provider}/orders',{method:'POST',mode:'no-cors'}).catch(()=>{})</script>`);
      if (path === '/orders-form') return page(`<h1>Orders</h1><form method="post" action="${provider}/orders"></form><script>document.forms[0].submit()</script>`);
      // Its form goes to an address that sends it on, method and body too, to another of its own.
      if (path === '/moved-login') return page(`<h1>Provider</h1><form method="post" action="/moved?next=${encodeURIComponent(next)}"><label>Password <input name="p" type="password"></label><button>Sign in</button></form>`);
      // Its form comes back to the app by a 307. `quiet`: its pages say nothing of where a request comes from, as some providers' do.
      if (path === '/returning-login') {
        if (searchParams.has('quiet')) res.setHeader('referrer-policy', 'no-referrer');
        return page('<h1>Provider</h1><form method="post" action="/to-app/form"><label>Password <input name="p" type="password"></label><button>Sign in</button></form>');
      }
      if (path === '/calling-login') return page(`<h1>Provider</h1><label>Password <input type="password"></label><button onclick="fetch('/to-app/session',{method:'POST',mode:'no-cors'}).catch(()=>{})">Sign in</button>`);
      if (path === '/leaving') {
        if (searchParams.has('quiet')) res.setHeader('referrer-policy', 'no-referrer');
        const form = (to: string, name: string, target = ''): string => `<form method="post" action="${to}/to-app/form-${name}" ${target}><button>Form ${name}</button></form>`;
        return page(`<h1>Shop</h1><button onclick="fetch('${other}/to-app/order',{method:'POST',mode:'no-cors'}).catch(()=>{})">Order elsewhere</button>${form(other, 'elsewhere')}${form(provider, 'provider')}${form(provider, 'frame', 'target="f"')}`
          + `<iframe name="f" src="${provider}/quiet"></iframe><a href="${provider}/login?next=${encodeURIComponent(`${app}/callback`)}">Continue</a>`);
      }
      if (path === '/orders-sent-on') return page(`<h1>Orders</h1><script>fetch('${other}/sent-on',{method:'POST',mode:'no-cors'}).catch(()=>{})</script>`);
      if (path === '/shop') {
        const send = (to: string): string => `fetch('${to}',{method:'POST',mode:'no-cors'}).catch(()=>{})`;
        return page(`<h1>Shop</h1><button onclick="${send(`${provider}/orders`)}">Order</button><button onclick="${send(`${other}/sent-on`)}">Order elsewhere</button>`
          + `<form method="post" action="${other}/sent-on-form" target="f"><button>Order by form</button></form><iframe name="f" src="${searchParams.get('frame') ?? 'about:blank'}"></iframe><a href="${provider}/login?next=${encodeURIComponent(`${app}/callback`)}">Continue</a>`);
      }
      // The provider's own calls come from the app's page: one as it opens, and one for the user name, before it asks for the password.
      if (path === '/embedded') return page(`<h1>Sign in</h1><div id="f"><label>User name <input></label><button id="go">Next</button></div><script>fetch('${provider}/v1/environment',{method:'POST',mode:'no-cors'}).catch(()=>{});document.getElementById('go').onclick=async()=>{await fetch('${provider}/v1/client/sign_ins',{method:'POST',mode:'no-cors'});await fetch('${provider}/v1/client/sign_ins/${ATTEMPT}/attempt',{method:'POST',mode:'no-cors'});document.getElementById('f').innerHTML='<label>Password <input type="password"></label><button>Sign in</button>'}</script>`);
      if (path === '/own-login') return page(`<h1>Sign in</h1><button onclick="fetch('/delete',{method:'POST'}).catch(()=>{})">Delete everything</button><a href="${provider}/login?next=${encodeURIComponent(`${app}/callback`)}">Continue</a>`);
      page((req.headers.cookie ?? '').includes('sid=1') ? `<h1>Hello</h1><script>fetch('/late',{method:'POST'}).catch(()=>{})</script>` : '<h1>Who are you?</h1>');
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const port = String((server.address() as AddressInfo).port);
    app = `http://localhost:${port}`;
    provider = `http://127.0.0.1:${port}`;
    other = `http://api.localhost:${port}`;
  });
  afterAll(async () => {
    for (const m of made) await closeBrowser(m.driver, { session: m.session, dir: priv.dir });
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
    priv.cleanup();
  }, 60_000);

  /** `listed`: the environment's addresses besides the app's. `origins`: the sites the recipe names. */
  const signIn = async (first: unknown[], calls?: string[], { listed = [], origins = [provider], kind = 'journey' }: { listed?: string[]; origins?: string[]; kind?: 'journey' | 'session' } = {}): Promise<string> => {
    const createDriver: SessionDriverFactory = (session, o) => { const driver = createAgentBrowserDriver(session, { binary: AB_BIN!, ...o }); made.push({ session, driver }); return driver; };
    const job = {
      contract: CONTRACT_VERSION, jobId: 'job_1', leaseId: 'lease_1', kind, capture: 'light', maxSeconds: 100, secrets: ['password', 'username'],
      target: { product: { id: 'books' }, environment: { id: 'e', name: 'staging' }, baseUrl: `${app}/`, baseUrls: { web: `${app}/` }, allowedOrigins: [app, ...listed], refusedHosts: [] },
      signIn: { how: 'recipe', role: 'member', origins, ...(calls !== undefined ? { calls } : {}), doneWhen: [{ kind: 'text', contains: 'Hello' }],
        steps: [...first, { event: { kind: 'fill', payload: '{{secret.password}}' }, targetName: 'Password' }, { event: { kind: 'click' }, targetName: 'Sign in', locator: { role: 'button' } }] },
      safety: { writes: 'none', rules: readOnlyRules([app, ...listed]) }, browser: { device: 'Desktop' },
      work: { journeyId: 'j', name: 'Look', role: 'member', window: {}, templates: { tag: 'hk000001' }, checks: [], pictures: [], steps: [] },
    } as unknown as Job;
    try {
      const b = await openSessionBrowser(job, { settings: DEFAULT_RUNNER_SETTINGS, env: priv.env, createDriver, secrets: storeFor([app, provider], { password: PASSWORD, username: 'member@books.test' }), secretsFromHoike: true }, () => undefined);
      await b.driver.open(`${app}/`); // signed in, and reading only
      await new Promise((r) => setTimeout(r, 700));
      return 'signed in';
    } catch (err) { return (err as Error).message; }
  };
  /** Opens a page, once signed in, that writes to the listed address, and answers what the guard stopped. */
  const ordersIn = async (over: object, deps: object, open = `${app}/orders`): Promise<string[]> => {
    const createDriver: SessionDriverFactory = (session, o) => { const driver = createAgentBrowserDriver(session, { binary: AB_BIN!, ...o }); made.push({ session, driver }); return driver; };
    const job = {
      contract: CONTRACT_VERSION, jobId: 'job_2', leaseId: 'lease_1', kind: 'journey', capture: 'light', maxSeconds: 100, secrets: [],
      target: { product: { id: 'books' }, environment: { id: 'e', name: 'staging' }, baseUrl: `${app}/`, baseUrls: { web: `${app}/` }, allowedOrigins: [app, provider], refusedHosts: [] },
      safety: { writes: 'none', rules: readOnlyRules([app, provider]) }, browser: { device: 'Desktop' },
      work: { journeyId: 'j', name: 'Look', role: 'member', window: {}, templates: { tag: 'hk000001' }, checks: [], pictures: [], steps: [] }, ...over,
    } as unknown as Job;
    const b = await openSessionBrowser(job, { settings: DEFAULT_RUNNER_SETTINGS, env: priv.env, createDriver, ...deps }, () => undefined);
    await b.driver.beginObservation!();
    await b.driver.open(open);
    await new Promise((r) => setTimeout(r, 700));
    const seen = await b.driver.endObservation!();
    expect(b.writePolicy.classify('POST', `${provider}/orders`)).toBe('write');
    return (seen.blockedWrites ?? []).map((w) => `${w.method} ${w.site ?? ''}${w.path}: ${w.why}`);
  };
  const login = (next: string) => ({ event: { kind: 'navigate', payload: `${provider}/login?next=${encodeURIComponent(next)}` } });
  const goTo = (payload: string) => ({ event: { kind: 'navigate', payload } });
  const click = (targetName: string) => ({ event: { kind: 'click' }, targetName, locator: { role: 'button' } });
  const heard = (by: string): string[] => posts.filter((p) => p.startsWith(by)).map((p) => p.split(' ')[1]!);

  it('a provider that sends to itself before anyone types signs in, and a callback page finishes with its own POST to the app', async () => {
    expect(await signIn([login(`${app}/callback`)])).toBe('signed in');
    expect(heard('provider')).toEqual(['/introspect', '/authenticate']);
    expect(heard('app')).toEqual(['/session']); // never `/late`, which the front page sends once signed in
    expect(cookies).toContain('sid=1');
    expect(cookies).not.toContain(SIGN_IN_COOKIE);
  }, 100_000);

  it('a provider that the environment lists among its addresses is still the provider: it sends to itself as its page opens, and the app is held as before', async () => {
    expect(await signIn([login(`${app}/callback`)], undefined, { listed: [provider] })).toBe('signed in');
    expect(heard('provider')).toEqual(['/introspect', '/authenticate']);
    expect(heard('app')).toEqual(['/session']);
  }, 100_000);

  it('a listed provider may send its own form on to another of its addresses', async () => {
    expect(await signIn([goTo(`${provider}/moved-login?next=${encodeURIComponent(`${app}/callback`)}`)], undefined, { listed: [provider] })).toBe('signed in');
    expect(heard('provider')).toEqual(['/moved', '/moved-here']);
  }, 100_000);

  it('a provider that the environment lists and the recipe doesn’t name: the live session that can’t sign in says which calls were stopped, whose address it is, and where to put it', async () => {
    const steps = [goTo('/embedded'), { event: { kind: 'fill', payload: '{{secret.username}}' }, targetName: 'User name' }, { ...click('Next'), wait: { for: { kind: 'element', targetName: 'Password', state: 'present' }, timeoutMs: 4_000 } }];
    const why = await signIn(steps, undefined, { listed: [provider], origins: [], kind: 'session' });
    expect(why).toContain('did not work at step 3 of 5');
    expect(why).toContain('`POST /v1/environment`');
    expect(why).not.toContain(ATTEMPT);
    expect(why).toContain('`POST /v1/client/sign_ins/…/attempt`'); // never the id in it
    expect(why).toContain(`If ${provider} is the sign-in provider’s, move it from the environment’s addresses to the recipe’s origins`);
    expect(blockedCallsIn(why)).toEqual([]); // no calls of the app's, for a person to add
    // Moved, it signs in.
    expect(await signIn(steps, undefined, { origins: [provider], kind: 'session' })).not.toContain('step 3');
  }, 100_000);

  it('once a recipe has signed in, a write to a listed address it went through is stopped and said', async () => {
    const signedInBy = { how: 'recipe', role: 'member', origins: [provider], doneWhen: [{ kind: 'text', contains: 'Hello' }],
      steps: [login(`${app}/callback`), { event: { kind: 'fill', payload: '{{secret.password}}' }, targetName: 'Password' }, { event: { kind: 'click' }, targetName: 'Sign in', locator: { role: 'button' } }] };
    expect(await ordersIn({ signIn: signedInBy, secrets: ['password'] }, { secrets: storeFor([app, provider], { password: PASSWORD }), secretsFromHoike: true })).toEqual(['POST /orders: this browser is read-only']);
    expect(heard('provider')).toEqual(['/introspect', '/authenticate']);
  }, 100_000);

  it('right after a sign-in whose recipe doesn’t name a listed address, a write to it is stopped with its site', async () => {
    const steps = [goTo('/three/start'), { event: { kind: 'fill', payload: '{{secret.username}}' }, targetName: 'User name' }, click('Next'), { event: { kind: 'fill', payload: '{{secret.password}}' }, targetName: 'Password' }, click('Sign in')];
    expect(await ordersIn({ signIn: { how: 'recipe', role: 'member', origins: [], doneWhen: [{ kind: 'text', contains: 'Hello' }], steps }, secrets: ['password', 'username'] }, { secrets: storeFor([app], { password: PASSWORD, username: 'member@books.test' }), secretsFromHoike: true })).toEqual([`POST ${provider}/orders: this browser is read-only`]);
    expect(heard('provider')).toEqual([]);
  }, 100_000);

  /** Signed in through the listed provider, then `open` is opened. */
  const afterRecipe = (open: string): Promise<string[]> => ordersIn({
    secrets: ['password'],
    signIn: { how: 'recipe', role: 'member', origins: [provider], doneWhen: [{ kind: 'text', contains: 'Hello' }],
      steps: [login(`${app}/callback`), { event: { kind: 'fill', payload: '{{secret.password}}' }, targetName: 'Password' }, { event: { kind: 'click' }, targetName: 'Sign in', locator: { role: 'button' } }] },
  }, { secrets: storeFor([app, provider], { password: PASSWORD }), secretsFromHoike: true }, open);

  it('once a recipe has signed in, a page that submits a form to a listed address as it opens is stopped at once, and so is a page of that address', async () => {
    for (const [open, path] of [[`${app}/orders-form`, '/orders'], [`${provider}/orders-form`, '/orders'], [`${app}/orders-sent-on`, '/sent-on']] as const) {
      posts = [];
      expect(await afterRecipe(open)).toEqual([`POST ${path}: this browser is read-only`]);
      expect(heard('provider')).toEqual(['/introspect', '/authenticate']);
    }
  }, 60_000);

  it('while a recipe signs in, a write from the app’s page to a listed address is stopped and named, also one that another site sends on to it', async () => {
    const orders = [click('Order'), click('Order elsewhere'), click('Order by form')];
    const go = { event: { kind: 'click' }, targetName: 'Continue' };
    for (const shop of ['/shop', `/shop?frame=${encodeURIComponent(`${provider}/quiet`)}`]) {
      posts = [];
      expect(await signIn([goTo(shop), ...orders, go], undefined, { listed: [provider] })).toBe('signed in');
      expect(heard('provider')).toEqual(['/introspect', '/authenticate']);
      expect(heard('app')).toEqual(['/session']);
    }
    const why = await signIn([goTo('/shop'), ...orders], undefined, { listed: [provider] });
    expect(blockedCallsIn(why)).toEqual(['POST /orders', 'POST /sent-on', 'POST /sent-on-form']);
  }, 100_000);

  it.each(['/leaving', '/leaving?quiet'])('while a recipe signs in, a write of the app’s page that another site, or the provider, sends back to the app is stopped and named: %s', async (leaving) => {
    const orders = [click('Order elsewhere'), click('Form elsewhere'), click('Form provider'), click('Form frame')];
    expect(await signIn([goTo(leaving), ...orders, { event: { kind: 'click' }, targetName: 'Continue' }])).toBe('signed in');
    expect(heard('app')).toEqual(['/session']);
    expect(heard('provider')).toEqual(['/to-app/form-provider', '/to-app/form-frame', '/introspect', '/authenticate']);
    posts = [];
    // A reason names three calls at most.
    for (const [some, named] of [[orders.slice(0, 2), ['POST /order', 'POST /form-elsewhere']], [orders.slice(2), ['POST /form-provider', 'POST /form-frame']]] as const) {
      expect(blockedCallsIn(await signIn([goTo(leaving), ...some]))).toEqual(named);
    }
    expect(heard('app')).toEqual([]);
  }, 160_000);

  it.each(['', '?quiet'])('a provider that comes back to the app by sending its own form on (a 307) signs in: %s', async (quiet) => {
    expect(await signIn([goTo(`${provider}/returning-login${quiet}`)])).toBe('signed in');
    expect(heard('provider')).toEqual(['/to-app/form']);
    expect(heard('app')).toEqual(['/form']);
  }, 100_000);

  it('a call that the provider’s page has sent on to the app is no return: it passes only when a person listed it', async () => {
    expect(blockedCallsIn(await signIn([goTo(`${provider}/calling-login`)]))).toEqual(['POST /session']);
    expect(heard('app')).toEqual([]);
    await signIn([goTo(`${provider}/calling-login`)], ['POST /session']);
    expect(heard('app')).toEqual(['/session']);
  }, 160_000);

  it('a person’s own sign-in frees none of the environment’s addresses: a write to one it went through is stopped and said', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'hoike-own-listed-'));
    try {
      const state = { cookies: [{ name: 'sid', value: '1', domain: 'localhost', path: '/', expires: -1, httpOnly: false, secure: false, sameSite: 'Lax' }], origins: [] };
      const stopped = await ordersIn({ kind: 'own_sign_in', signIn: { how: 'own_session', role: 'member', origins: [provider] }, work: { role: 'member', roleName: 'Member', startPath: '/' } }, { secrets: storeFor([], {}), savedSessions: savedSessionsIn(join(dir, 'sessions')), madeByPerson: { state, mayKeep: async () => undefined } });
      expect(stopped).toEqual(['POST /orders: this browser is read-only']);
      expect(posts).toEqual([]);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }, 100_000);

  it('an app host named as a site of the sign-in is still the app: its page sends nothing as it opens', async () => {
    const why = await signIn([{ event: { kind: 'navigate', payload: '/login' } }], undefined, { origins: [app, provider] });
    expect(blockedCallsIn(why)).toEqual(['POST /introspect']);
    expect(posts).toEqual([]);
  }, 100_000);

  it('a site that the sign-in page sends to and the recipe doesn’t name is stopped and named, with what to do', async () => {
    const why = await signIn([{ event: { kind: 'navigate', payload: `${provider}/elsewhere` } }]);
    expect(why).toContain(`tried to send to ${other} but the recipe doesn’t name it`);
    expect(why).toContain("add it to the recipe's origins");
    expect(posts).toEqual([]);
  }, 100_000);

  it('a provider whose last page posts a form to the app signs in', async () => {
    expect(await signIn([login('/post-back')])).toBe('signed in');
    expect(heard('app')).toEqual(['/form']);
  }, 100_000);

  it('a click that writes on the app before anything is typed is stopped, though the sign-in then works', async () => {
    expect(await signIn([{ event: { kind: 'navigate', payload: '/own-login' } }, { event: { kind: 'click' }, targetName: 'Delete everything' }, { event: { kind: 'click' }, targetName: 'Continue' }])).toBe('signed in');
    expect(heard('app')).toEqual(['/session']);
  }, 100_000);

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
