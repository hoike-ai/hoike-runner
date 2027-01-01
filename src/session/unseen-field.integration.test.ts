import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CONTRACT_VERSION, type Job } from '../contract/index.js';
import { DEFAULT_RUNNER_SETTINGS, readOnlyRules } from '../contract/safety.js';
import { createAgentBrowserDriver } from '../medium/browser/agent-browser-driver.js';
import { AB_BIN, closeBrowser, privateAgentBrowserEnv } from '../medium/browser/real-chrome.testkit.js';
import { storeFor } from '../secrets/test-kit.js';
import type { TakenPicture } from '../job/picture.js';
import { openSessionBrowser, type SessionDriverFactory } from './browser.js';
import { SignInFailed } from './sign-in.js';

// Opt-in: a sign-in in two pages, whose first one already holds a password field that nobody sees, for password managers. The second page comes a moment after Continue, with a field of its own.
//   HOIKE_AB_BIN=/path/to/agent-browser pnpm vitest run src/session/unseen-field.integration.test.ts

const PASSWORD = 'correct-horse/9 &c';
const EMAIL = 'owner@books.test';

const SIGN_IN = (delay: number): string => `<!doctype html><title>Sign in to Books</title><meta name="viewport" content="width=device-width, initial-scale=1">
<main><form id="first"><h1>Sign in</h1><label>Email address <input name="e" type="email"></label>
<div style="position:absolute;opacity:0;height:0;pointer-events:none;margin-top:-1rem"><label>Password <input name="p" type="password" tabindex="-1"></label></div>
<button>Continue</button></form></main>
<script>
document.getElementById('first').addEventListener('submit', function (e) {
  e.preventDefault();
  setTimeout(function () {
    document.querySelector('main').innerHTML = '<form id="second" method="post" action="/session" novalidate><h1>Enter your password</h1><label>Password <input name="p" type="password"></label><div id="said"></div><button>Continue</button></form>';
    document.getElementById('second').addEventListener('submit', function (e) {
      var typed = e.target.p.value;
      if (typed !== '' && typed.indexOf('wrong') < 0) return;
      e.preventDefault();
      document.getElementById('said').innerHTML = '<p role="alert">' + (typed === '' ? 'Enter your password.' : 'That password is not right.') + '</p>';
    });
  }, ${String(delay)});
});
</script>`;

const FORM = '<form method="post" action="/session" target="_top"><label>Password <input name="p" type="password"></label><button>Continue</button></form>';

/** The form a person sees, where a page program of the main document doesn't look, and after it in the page a field that nobody sees. What is typed there is told to the server. */
const AWAY = (where: 'shadow' | 'closed' | 'frame' | 'modal'): string => `<!doctype html><title>Sign in to Books</title>
<main><form id="first"><h1>Sign in</h1><label>Email address <input name="e" type="email"></label><button>Next</button></form></main>
<script>
document.getElementById('first').addEventListener('submit', function (e) {
  e.preventDefault();
  var form = '${FORM}';
  document.querySelector('main').innerHTML = '<div id="seen"></div><div style="position:absolute;opacity:0;pointer-events:none"><label>Password <input id="unseen" type="password"></label></div>';
  document.getElementById('unseen').addEventListener('input', function () { new Image().src = '/typed-unseen'; });
  var at = document.getElementById('seen');
  if ('${where}' === 'frame') { var f = document.createElement('iframe'); f.src = '/form'; at.appendChild(f); return; }
  var root = at.attachShadow({ mode: '${where}' === 'closed' ? 'closed' : 'open' });
  root.innerHTML = '${where}' === 'modal' ? '<dialog>' + form + '</dialog>' : form;
  if ('${where}' === 'modal') root.querySelector('dialog').showModal();
});
</script>`;

/** A demo's sign-in, which says its password and never asks for it. */
const HINT = `<!doctype html><title>Sign in to Books</title><main><label>Email address <input name="e" type="email"></label><button>Continue</button><p>Demo password: ${PASSWORD.replace('&', '&amp;')}</p></main>`;

describe.skipIf(!AB_BIN)('a password field that nobody sees, in a real browser', () => {
  const priv = privateAgentBrowserEnv();
  const made: Array<{ session: string; driver: ReturnType<typeof createAgentBrowserDriver> }> = [];
  let server: http.Server;
  let origin = '';
  let typedUnseen = 0;
  let typedSeen = 0;
  beforeAll(async () => {
    server = http.createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://x');
      if (req.method === 'POST') { res.writeHead(303, { location: '/dashboard', 'set-cookie': 'sid=1; Path=/' }).end(); return; }
      if (url.pathname === '/typed-unseen') { typedUnseen++; res.writeHead(204).end(); return; }
      if (url.pathname === '/form') { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(`<!doctype html>${FORM}<script>document.querySelector('[type=password]').addEventListener('input', function () { new Image().src = '/typed-seen'; });</script>`); return; }
      if (url.pathname === '/typed-seen') { typedSeen++; res.writeHead(204).end(); return; }
      const page = url.searchParams.get('page');
      if (page !== null) { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(page === 'hint' ? HINT : AWAY(page as 'shadow')); return; }
      const inside = (req.headers.cookie ?? '').includes('sid=1');
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(url.pathname === '/dashboard' && inside ? '<!doctype html><title>Books</title><h1>Dashboard</h1>' : SIGN_IN(Number(url.searchParams.get('delay') ?? 0)));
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

  const signIn = async (device: unknown, delay: number, secrets = { email: EMAIL, pw: PASSWORD }, page?: string): Promise<string> => {
    const createDriver: SessionDriverFactory = (session, o) => {
      const driver = createAgentBrowserDriver(session, { binary: AB_BIN!, ...o });
      made.push({ session, driver });
      return driver;
    };
    const job = {
      contract: CONTRACT_VERSION, jobId: 'job_1', leaseId: 'lease_1', kind: 'journey', capture: 'light', maxSeconds: 100, secrets: ['email', 'pw'],
      target: { product: { id: 'books' }, environment: { id: 'e', name: 'staging' }, baseUrl: `${origin}/dashboard`, baseUrls: { web: `${origin}/dashboard` }, allowedOrigins: [origin], refusedHosts: [] },
      signIn: { how: 'recipe', role: 'owner', origins: [], doneWhen: [{ kind: 'text', contains: 'Dashboard' }], steps: [
        { event: { kind: 'navigate', payload: page === undefined ? `/sign-in?delay=${String(delay)}` : `/sign-in?page=${page}` }, wait: { for: { kind: 'element', targetName: 'Email address', state: 'present' }, timeoutMs: 8000 } },
        { event: { kind: 'fill', payload: '{{secret.email}}' }, targetName: 'Email address' },
        { event: { kind: 'click' }, targetName: page === undefined || page === 'hint' ? 'Continue' : 'Next', wait: { for: { kind: 'element', targetName: 'Password', state: 'present' }, timeoutMs: 8000 } },
        { event: { kind: 'fill', payload: '{{secret.pw}}' }, targetName: 'Password' },
        { event: { kind: 'click' }, targetName: 'Continue', wait: { for: { kind: 'url', pattern: '/dashboard' }, timeoutMs: 5000 } },
      ] },
      safety: { writes: 'none', rules: readOnlyRules([origin]) }, browser: { device },
      work: { journeyId: 'j', name: 'Look', role: 'owner', window: {}, templates: { tag: 'hk000001' }, checks: [], pictures: [], steps: [] },
    } as unknown as Job;
    const b = await openSessionBrowser(job, { settings: DEFAULT_RUNNER_SETTINGS, env: priv.env, createDriver, secrets: storeFor([origin], secrets), keyType: 'customer' }, () => undefined);
    try {
      await b.driver.open(`${origin}/dashboard`);
      return (await b.driver.snapshot()).elements.map((e) => e.name ?? '').join(' ');
    } finally { await b.close(); }
  };

  it.each([['iPhone 15', 0], ['iPhone 15', 1500], ['Desktop', 1500]] as const)('%s, with the second page %i ms after Continue: the password goes into the field a person sees', async (device, delay) => {
    expect(await signIn(device, delay)).toContain('Dashboard');
  }, 60_000);

  it('a sign-in that fails on a phone keeps the page it failed on, as the phone showed it', async () => {
    const err = await signIn('iPhone 15', 0, { email: EMAIL, pw: 'wrong-horse/9 &c' }).then(() => undefined, (e: unknown) => e);
    expect(err).toBeInstanceOf(SignInFailed);
    const page = (err as SignInFailed).page!;
    expect(page).toMatchObject({ address: `${origin}/sign-in?delay=0`, title: 'Sign in to Books', alerts: ['That password is not right.'], taken: { image: { contentType: 'image/png' } } });
    expect(page.text).toContain('That password is not right.');
    expect(JSON.stringify({ ...page, taken: undefined })).not.toContain('wrong-horse');
    const { image } = page.taken as TakenPicture;
    expect(image.width! / image.height!).toBeCloseTo(393 / 852, 1);
  }, 60_000);

  it.each(['shadow', 'closed'])('a field people see in a %s shadow root is not left out for one nobody sees: nothing is typed, and the step says there are two', async (page) => {
    typedUnseen = 0;
    const err = await signIn('Desktop', 0, undefined, page).then(() => undefined, (e: unknown) => e);
    expect(err).toBeInstanceOf(SignInFailed);
    expect((err as Error).message).toMatch(/matches 2 textbox/);
    expect(typedUnseen).toBe(0);
  }, 60_000);

  it('a field people see in a modal dialog takes the password, and the one nobody sees doesn’t', async () => {
    typedUnseen = 0;
    expect(await signIn('Desktop', 0, undefined, 'modal')).toContain('Dashboard');
    expect(typedUnseen).toBe(0);
  }, 60_000);

  it('a field people see in a frame takes the password, and the one nobody sees doesn’t', async () => {
    typedUnseen = typedSeen = 0;
    // Whether the frame may then send its form is the request guard's to say, and not what is asked here.
    await signIn('Desktop', 0, undefined, 'frame').catch((e: unknown) => { expect(e).toBeInstanceOf(SignInFailed); });
    expect(typedSeen).toBeGreaterThan(0);
    expect(typedUnseen).toBe(0);
  }, 60_000);

  it('a page that prints the saved password has no picture, though the sign-in failed before typing it', async () => {
    const err = await signIn('Desktop', 0, undefined, 'hint').then(() => undefined, (e: unknown) => e);
    expect(err).toBeInstanceOf(SignInFailed);
    const page = (err as SignInFailed).page!;
    expect(page.text.join(' ')).toContain('[redacted]');
    expect(page.taken).toEqual({ error: expect.stringContaining('shows a password or secret of this sign-in') });
  }, 60_000);
});
