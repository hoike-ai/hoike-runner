import { mkdtempSync, rmSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { CONTRACT_VERSION, type Job } from '../contract/index.js';
import { DEFAULT_RUNNER_SETTINGS, readOnlyRules } from '../contract/safety.js';
import { createAgentBrowserDriver } from '../medium/browser/agent-browser-driver.js';
import { AB_BIN, closeBrowser, privateAgentBrowserEnv } from '../medium/browser/real-chrome.testkit.js';
import { savedSessionsIn } from '../secrets/saved-sessions.js';
import { storeFor } from '../secrets/test-kit.js';
import { openSessionBrowser, type OpenBrowserDeps, type SessionDriverFactory } from './browser.js';

// Opt-in, like sign-in.integration.test.ts: the writes that no script of a page sees leave, while a recipe signs in. The network guard is what stops them, so nothing here may arrive
// but what the page's guard released, within the sign-in's count. The app is `localhost`, the provider is 127.0.0.1.
//   HOIKE_AB_BIN=/path/to/agent-browser pnpm vitest run src/session/sign-in-wall.integration.test.ts

const PASSWORD = 'correct-horse/9 &c';
const FIELD = '<label>Password <input name="p" type="password"></label>';
const CODE = '<label>Code <input autocomplete="one-time-code"></label>';
const click = (targetName: string) => ({ event: { kind: 'click' }, targetName, locator: { role: 'button' } });
const goTo = (payload: string) => ({ event: { kind: 'navigate', payload } });

describe.skipIf(!AB_BIN)('what leaves while a recipe signs in, in a real browser', () => {
  const priv = privateAgentBrowserEnv();
  const made: Array<{ session: string; driver: ReturnType<typeof createAgentBrowserDriver> }> = [];
  /** Every request that may write, as `app POST /path` or `provider POST /path`. */
  let writes: string[] = [];
  let server: http.Server;
  let app = '';
  let provider = '';
  beforeEach(() => { writes = []; });

  /** A form in a shadow root: made by a script, or written in the page's own HTML where no script can reach it. */
  const inShadow = (form: string, how: 'script' | 'closed'): string => (how === 'closed' ? `<div><template shadowrootmode="closed">${form}</template></div>`
    : `<div id="host"></div><script>document.getElementById('host').attachShadow({mode:'open'}).innerHTML=${JSON.stringify(form)}</script>`);
  const form = (to: string, button: string, more = '', target = ''): string => `<form method="post" action="${to}" target="${target}">${more}<button>${button}</button></form>`;
  const pages = (): Record<string, string> => ({
    '/sign-in': `<h1>Sign in</h1>${form('/session', 'Sign in', FIELD)}`,
    '/shadow': `<h1>Shop</h1>${inShadow(form('/w/shadow', 'Order'), 'script')}`,
    '/shadow-closed': `<h1>Shop</h1>${inShadow(form('/w/shadow-closed', 'Order'), 'closed')}`,
    '/shadow-provider': `<h1>Shop</h1>${inShadow(form(`${provider}/w/listed`, 'Order'), 'closed')}`,
    '/sandbox': `<h1>Shop</h1><iframe sandbox="allow-forms" srcdoc='${form(`${app}/w/sandbox`, 'Order')}'></iframe>`,
    '/csp': '<h1>Shop</h1><img src="https://nowhere.invalid/x.png"><button>Order</button>',
    '/override': `<h1>Shop</h1><button onclick="fetch('/w/gone?_method=DELETE').catch(()=>{});fetch('/w/header',{headers:{'X-HTTP-Method-Override':'PUT'}}).catch(()=>{})">Order</button>`,
    // A sign-in that is a web component, one that sends with a request that stops the page, and one whose answer loads itself again.
    '/component': `<h1>Sign in</h1>${inShadow(form('/session', 'Sign in', FIELD), 'script')}`,
    '/waiting': `<h1>Sign in</h1>${FIELD}<button onclick="const x=new XMLHttpRequest();x.open('POST','/session-call',false);x.send();location.href='/'">Sign in</button>`,
    '/reloading': `<h1>Sign in</h1>${form('/reloads', 'Sign in', FIELD)}`,
    '/canceling': `<h1>Sign in</h1><form method="post" action="/session-call">${FIELD}<button>Sign in</button></form><script>document.forms[0].addEventListener('submit',async(e)=>{e.preventDefault();await fetch('/session-call',{method:'POST'});location.href='/finish'})</script>`,
    // A mailed code that its page sends by itself once it is whole, and again by a click.
    '/mailed': `<h1>Enter the code we sent</h1>${CODE}<button onclick="fetch('/session-call',{method:'POST'}).then(()=>{location.href='/finish'})">Continue</button><script>document.querySelector('input').addEventListener('input',(e)=>{if(e.target.value.length===6)fetch('/code-check',{method:'POST'})})</script>`,
    '/finish': `<h1>One moment</h1><script>fetch('/finished',{method:'POST'}).then(()=>{location.href='/'})</script>`,
    '/hidden-return': `<h1>Shop</h1><iframe src="${provider}/returns-by-itself"></iframe><button>Order</button>`,
    // The provider's own pages.
    '/returns-by-itself': `<form method="post" action="/to-app/w/delete-account"></form><script>document.forms[0].submit()</script>`,
    '/four': `<h1>Provider</h1>${CODE}${[1, 2, 3, 4].map((n) => form(`/to-app/w/return-${String(n)}`, `Send ${String(n)}`, '', 'f')).join('')}<iframe name="f"></iframe>`,
    '/login': `<h1>Provider</h1>${form('/to-app/callback', 'Sign in', FIELD)}`,
    '/shadow-on-open': `<h1>Shop</h1><div id="host"></div><script>const r=document.getElementById('host').attachShadow({mode:'open'});r.innerHTML='<form method="post" action="/w/on-open"><button>x</button></form>';r.querySelector('button').click()</script>`,
  });

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      const { pathname: path, searchParams } = new URL(req.url ?? '/', 'http://x');
      const at = (req.headers.host ?? '').startsWith('localhost') ? 'app' : 'provider';
      const page = (body: string, headers: Record<string, string> = {}): void => { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', ...headers }).end(`<!doctype html><title>x</title><main>${body}</main>`); };
      if (req.method !== 'GET' || searchParams.has('_method') || req.headers['x-http-method-override'] !== undefined) {
        writes.push(`${at} ${req.method ?? ''} ${path}`);
        req.resume();
        const signedIn = { 'set-cookie': 'sid=1; Path=/' };
        if (at === 'provider' && path.startsWith('/to-app/')) return void res.writeHead(307, { location: `${app}${path.slice('/to-app'.length)}` }).end();
        if (path === '/session') return void res.writeHead(303, { ...signedIn, location: '/' }).end();
        if (path === '/reloads') return page('<h1>Hello</h1><script>location.reload()</script>', signedIn);
        // Where the provider comes back to: the page finishes with a call of its own.
        if (path === '/callback') return page('<h1>One moment</h1><script>fetch(\'/finished\',{method:\'POST\'}).then(()=>{location.href=\'/\'})</script>');
        return void res.writeHead(200, path === '/session-call' || path === '/finished' ? signedIn : {}).end('{}');
      }
      const known = pages()[path];
      if (known !== undefined) return page(known, path === '/csp' ? { 'content-security-policy': "img-src 'self'; report-uri /w/csp" } : {});
      page((req.headers.cookie ?? '').includes('sid=1') ? '<h1>Hello</h1>' : `<h1>Who are you?</h1>${path === '/' ? pages()['/hidden-return']! : ''}`);
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const port = String((server.address() as AddressInfo).port);
    app = `http://localhost:${port}`;
    provider = `http://127.0.0.1:${port}`;
  });
  afterAll(async () => {
    await Promise.all(made.map((m) => closeBrowser(m.driver, { session: m.session, dir: priv.dir })));
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
    priv.cleanup();
  }, 60_000);

  const createDriver: SessionDriverFactory = (session, o) => { const driver = createAgentBrowserDriver(session, { binary: AB_BIN!, ...o }); made.push({ session, driver }); return driver; };
  const open = (steps: unknown[], { listed = [], deps = {} }: { listed?: string[]; deps?: Partial<OpenBrowserDeps> } = {}) => openSessionBrowser({
    contract: CONTRACT_VERSION, jobId: 'job_1', leaseId: 'lease_1', kind: 'journey', capture: 'light', maxSeconds: 100, secrets: ['password'],
    target: { product: { id: 'books' }, environment: { id: 'e', name: 'staging' }, baseUrl: `${app}/`, baseUrls: { web: `${app}/` }, allowedOrigins: [app, ...listed], refusedHosts: [] },
    signIn: { how: 'recipe', role: 'member', origins: [provider], doneWhen: [{ kind: 'text', contains: 'Hello' }], steps },
    safety: { writes: 'none', rules: readOnlyRules([app, ...listed]) }, browser: { device: 'Desktop' },
    work: { journeyId: 'j', name: 'Look', role: 'member', window: {}, templates: { tag: 'hk000001' }, checks: [], pictures: [], steps: [] },
  } as unknown as Job, { settings: DEFAULT_RUNNER_SETTINGS, env: priv.env, createDriver, secrets: storeFor([app, provider], { password: PASSWORD }), secretsFromHoike: true, ...deps }, () => undefined);
  const signIn = (steps: unknown[], more: Parameters<typeof open>[1] = {}): Promise<string> => open(steps, more).then(() => 'signed in', (e: Error) => e.message);
  const typed = { event: { kind: 'fill', payload: '{{secret.password}}' }, targetName: 'Password' };
  const code = { event: { kind: 'fill', payload: '{{inbox.code}}' }, targetName: 'Code' };
  const mail = async (): Promise<string> => '482913';
  const onApp = [goTo('/sign-in'), typed, click('Sign in')];
  /** A sign-in that ends on a page that shows nothing, so that it fails and says what was stopped. */
  const nowhere = goTo('/nowhere');

  it.each([
    ['a form in a shadow root', '/shadow', 'POST /w/shadow'],
    ['a form in a closed shadow root', '/shadow-closed', 'POST /w/shadow-closed'],
    ['a form in a shadow root, to a listed address', '/shadow-provider', 'POST /w/listed'],
    ['a form in a sandboxed frame', '/sandbox', 'POST /w/sandbox'],
    ['a report of the page’s content policy', '/csp', 'POST /w/csp'],
    ['a read that asks to be taken as a write', '/override', 'DELETE /w/gone'],
  ])('%s doesn’t leave before anything is typed, and is named', async (_name, path, named) => {
    const listed = path === '/shadow-provider' ? [provider] : [];
    const [works, why] = await Promise.all([signIn([goTo(path), click('Order'), ...onApp], { listed }), signIn([goTo(path), click('Order'), nowhere, click('Nothing')], { listed })]);
    expect(works).toBe('signed in');
    expect(writes).toEqual(['app POST /session']);
    expect(why).toContain(named);
  }, 120_000);

  it('a page that answers the sign-in’s form and loads itself again sends the form once', async () => {
    expect(await signIn([goTo('/reloading'), typed, click('Sign in')])).toBe('signed in');
    expect(writes).toEqual(['app POST /reloads']);
  }, 100_000);

  it('a provider sends nothing back to the app before anything is typed, by a click or by itself, and it is named', async () => {
    const why = await signIn([goTo(`${provider}/four`), ...[1, 2, 3].map((n) => click(`Send ${String(n)}`)), nowhere, click('Nothing')]);
    for (const n of [1, 2, 3]) expect(why).toContain(`POST /w/return-${String(n)}`);
    expect(await signIn([goTo('/hidden-return'), click('Order'), nowhere, click('Nothing')])).toContain('POST /w/delete-account');
    expect(writes.filter((w) => w.startsWith('app'))).toEqual([]);
  }, 120_000);

  it('a provider that comes back by a 307, to a page that finishes with a call of its own, signs in; what it sends back is counted', async () => {
    expect(await signIn([goTo(`${provider}/login`), typed, click('Sign in')])).toBe('signed in');
    expect(writes).toEqual(['provider POST /to-app/callback', 'app POST /callback', 'app POST /finished']);
    writes = [];
    // One value typed lets two through, whoever sends them.
    const more = await signIn([goTo(`${provider}/login`), typed, goTo(`${provider}/four`), ...[1, 2, 3].map((n) => click(`Send ${String(n)}`)), nowhere, click('Nothing')]);
    expect(writes.filter((w) => w.startsWith('app'))).toEqual(['app POST /w/return-1', 'app POST /w/return-2']);
    expect(more).toContain('POST /w/return-3');
  }, 120_000);

  it('a mailed code lets two more through, by itself and by a click, and the page it leads to finishes', async () => {
    expect(await signIn([goTo('/mailed'), code, click('Continue')], { deps: { mail } })).toBe('signed in');
    expect(writes).toEqual(['app POST /code-check', 'app POST /session-call', 'app POST /finished']);
  }, 100_000);

  it('what a mailed code lets through is counted where the page’s guard sees nothing: a fourth that the provider sends back is stopped', async () => {
    const why = await signIn([goTo(`${provider}/four`), code, ...[1, 2, 3, 4].map((n) => click(`Send ${String(n)}`)), nowhere, click('Nothing')], { deps: { mail } });
    expect(writes.filter((w) => w.startsWith('app'))).toEqual([1, 2, 3].map((n) => `app POST /w/return-${String(n)}`));
    expect(why).toContain('POST /w/return-4');
  }, 100_000);

  it('while a saved session is only being checked the provider sends nothing back either', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'hoike-wall-'));
    try {
      const savedSessions = savedSessionsIn(join(dir, 'sessions'));
      const deps = { secretsFromHoike: false, savedSessions };
      expect(await signIn(onApp, { deps })).toBe('signed in');
      writes = [];
      const state = { cookies: [{ name: 'sid', value: 'over', domain: 'localhost', path: '/', expires: -1, httpOnly: false, secure: false, sameSite: 'Lax' }], origins: [] };
      const expired = { ...savedSessions, read: () => state } as typeof savedSessions;
      expect(await signIn(onApp, { deps: { ...deps, savedSessions: expired } })).toBe('signed in');
      expect(writes).toEqual(['provider POST /to-app/w/delete-account', 'app POST /session']);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }, 120_000);

  it.each([
    ['a form in a shadow root', '/component', ['/session']],
    ['a call that stops the page until it is answered', '/waiting', ['/session-call']],
    ['a form that its page cancels and sends itself, then one more call', '/canceling', ['/session-call', '/finished']],
  ])('%s still signs in', async (_name, path, sent) => {
    expect(await signIn([goTo(path), typed, click('Sign in')])).toBe('signed in');
    expect(writes).toEqual(sent.map((p) => `app POST ${p}`));
  }, 100_000);

  it('after the sign-in, a page that submits a form in a shadow root as it opens is stopped at once', async () => {
    const b = await open(onApp);
    await b.driver.beginObservation!();
    const from = Date.now();
    await b.driver.open(`${app}/shadow-on-open`);
    expect(Date.now() - from).toBeLessThan(10_000);
    expect((await b.driver.endObservation!()).blockedWrites).toMatchObject([{ method: 'POST', path: '/w/on-open' }]);
    expect(writes).toEqual(['app POST /session']);
  }, 100_000);
});
