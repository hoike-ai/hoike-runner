import { randomBytes } from 'node:crypto';
import http from 'node:http';
import net, { type AddressInfo } from 'node:net';
import { originOf } from '../contract/parts.js';
import { MAX_OWN_SITES } from '../contract/sign-in.js';
import type { SavedState } from '../core/browser-state.js';
import { startSignInChrome, type SignInChrome } from '../medium/browser/sign-in-chrome.js';
import { readState } from '../medium/browser/storage-state.js';
import { withoutSecrets } from '../secrets/store.js';
import { stateForSites } from '../secrets/saved-sessions.js';
import { abortableSleep } from '../steps/wait.js';
import { sitesOf, type SignInSites } from './own-session.js';

// A person signs in themselves, in ordinary Chrome on this computer. Sign-in pages turn away a browser that a program drives, so nothing is attached to this one until the person says
// they are done: it is the Chrome they know, with an empty profile of its own, and no flag of ours but the port. Meanwhile the runner only asks that port which pages are open, and keeps the
// names of their sites. The button is on a second tab, a page this process serves, so nothing of ours is on the app's page.

/** Why there is no session, in words for a person. */
export class OwnWindowFailed extends Error {
  constructor(message: string, cause?: unknown) { super(message, { cause }); this.name = 'OwnWindowFailed'; }
}

export interface OwnWindowRequest {
  chromePath: string;
  /** The page to open: the role's first. */
  address: string;
  roleName: string;
  appOrigins: readonly string[];
  /** Whose environment Chrome gets, without this runner's secrets. */
  env: NodeJS.ProcessEnv;
  /** Aborted: the window is closed and its profile is gone when this ends. */
  signal: AbortSignal;
  /** How long the person has. */
  waitMs: number;
}
export interface OwnWindowResult {
  /** What the browser held for the app's own sites and `sites`. As good as a password. */
  state: SavedState;
  /** The sites besides the app's own that the window was on, by origin. */
  followed: string[];
  /** The sites besides the target's that the session is kept for: those on the app's own domain, and any other that the person confirmed by name. */
  sites: string[];
}

const POLL_MS = 500;
const START_MS = 30_000;

export async function signInYourself(o: OwnWindowRequest): Promise<OwnWindowResult> {
  const followed = new Set<string>();
  const port = await freePort();
  const cdpUrl = async (): Promise<string> => {
    const url = await browserAddress(port);
    if (url === undefined) throw new OwnWindowFailed('The browser stopped answering, so the sign-in could not be read. Try again.');
    return url;
  };
  // Whose a site is only the browser can say, by its cookies: they are read, of every site, once the person says they are done, and leave this function only for the sites that are kept.
  const sites = async (): Promise<SignInSites> => sitesOf(await readState(await cdpUrl(), []), o.appOrigins, [...followed]);
  const button = await serveButton(o.roleName, async () => (await sites()).others);
  let chrome: SignInChrome | undefined;
  try {
    // The port is named, and not 0: Chrome tells pages that a program drives it when it is asked to choose the port itself.
    chrome = await startSignInChrome({ chromePath: o.chromePath, env: withoutSecrets(o.env), args: [`--remote-debugging-port=${String(port)}`, '--no-first-run', '--no-default-browser-check', o.address, button.address] });
    const { gone } = chrome;
    const cancelled = new Promise<'cancelled'>((resolve) => { if (o.signal.aborted) resolve('cancelled'); else o.signal.addEventListener('abort', () => resolve('cancelled'), { once: true }); });

    await ourChromeAnswers(port, button.address, Promise.race([gone, cancelled]));
    const watching = new AbortController();
    let shut!: () => void;
    const closed = new Promise<'gone'>((resolve) => { shut = () => resolve('gone'); });
    const watched = followSites(port, button.address, watching.signal, (site) => {
      if (site !== button.origin && !o.appOrigins.includes(site) && followed.size < MAX_OWN_SITES) followed.add(site);
    }, shut);
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<'late'>((resolve) => { timer = setTimeout(() => resolve('late'), o.waitMs); });
    let how: 'gone' | 'cancelled' | 'late' | { confirmed: string[] };
    try {
      how = await Promise.race([button.pressed, gone, closed, cancelled, late]);
    } finally {
      clearTimeout(timer);
      watching.abort();
      await watched;
    }
    if (how === 'gone') throw new OwnWindowFailed(`The browser window was closed before “I’ve signed in” was pressed, so nothing was kept. Ask to sign in as ${o.roleName} again, and press the button on the second tab.`);
    if (how === 'late') throw new OwnWindowFailed(`Nobody pressed “I’ve signed in” within ${String(Math.round(o.waitMs / 60_000))} minutes, so the window was closed and nothing was kept.`);
    if (how === 'cancelled') throw new OwnWindowFailed('The sign-in was stopped, and nothing was kept.');

    const kept = [...how.confirmed, ...(await sites()).own].slice(0, MAX_OWN_SITES);
    const all = [...o.appOrigins, ...kept];
    return { state: stateForSites(await readState(await cdpUrl(), all), all), followed: [...followed], sites: kept };
  } finally {
    await button.close();
    await chrome?.end();
  }
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => { const { port } = probe.address() as AddressInfo; probe.close(() => resolve(port)); });
  });
}

// ---------------------------------------------------------------- what the port is asked

async function ask(port: number, path: '/json/list' | '/json/version'): Promise<unknown> {
  const res = await fetch(`http://127.0.0.1:${String(port)}${path}`, { signal: AbortSignal.timeout(3_000), redirect: 'error' });
  return res.json();
}

async function browserAddress(port: number): Promise<string | undefined> {
  try {
    const { webSocketDebuggerUrl: url } = await ask(port, '/json/version') as { webSocketDebuggerUrl?: unknown };
    return typeof url === 'string' ? url : undefined;
  } catch { return undefined; }
}

/** Waits until the port answers, and is this Chrome's: only the browser we started has the page with the button open, at an address nobody else knows. */
async function ourChromeAnswers(port: number, buttonAddress: string, over: Promise<string>): Promise<void> {
  let ended: string | undefined;
  void over.then((how) => { ended = how; });
  for (const until = Date.now() + START_MS; Date.now() < until && ended === undefined;) {
    if ((await openPages(port).catch((): string[] => [])).includes(buttonAddress)) return;
    await abortableSleep(200);
  }
  if (ended === 'cancelled') throw new OwnWindowFailed('The sign-in was stopped, and nothing was kept.');
  throw new OwnWindowFailed('A browser window could not be opened on the runner’s computer. Check that Chrome opens there, and that somebody is signed in to that computer, then try again.');
}

/** The addresses of the web pages that are open. */
const openPages = async (port: number): Promise<string[]> =>
  (await ask(port, '/json/list') as Array<{ type?: unknown; url?: unknown }>).flatMap((p) => (p.type === 'page' && typeof p.url === 'string' && /^https?:/i.test(p.url) ? [p.url] : []));

/**
 * Tells the origins of the pages that are open, again and again, and nothing else of them. `closed`: the tab with the button was there and is not any more. On a Mac, Chrome goes on
 * after its last window is closed, so its process doesn't say that.
 */
async function followSites(port: number, buttonAddress: string, signal: AbortSignal, met: (origin: string) => void, closed: () => void): Promise<void> {
  let missing: number | undefined; // undefined until the button was seen
  while (!signal.aborted) {
    try {
      const urls = await openPages(port);
      for (const url of urls) { const site = originOf(url); if (site !== undefined) met(site); }
      // The page that asks about other sites is under the same path.
      if (urls.some((url) => url.startsWith(buttonAddress))) missing = 0;
      else if (missing !== undefined && ++missing === 3) closed();
    } catch { /* asked again in a moment */ }
    await abortableSleep(POLL_MS, signal);
  }
}

// ---------------------------------------------------------------- the second tab

export interface ButtonPage {
  origin: string;
  /** With the path nobody can guess. */
  address: string;
  /** Once the person is done: the other sites they said the session is to be kept for. Rejects when `others` does. */
  pressed: Promise<{ confirmed: string[] }>;
  close(): Promise<void>;
}

const escaped = (text: string): string => text.replace(/[&<>"']/g, (c) => `&#${String(c.charCodeAt(0))};`);

const page = (title: string, body: string): string => `<!doctype html><html lang="en"><meta charset="utf-8"><title>${title}</title>
<style>body{font:18px/1.5 system-ui,sans-serif;max-width:32rem;margin:15vh auto;padding:0 1.5rem;color:#1b1b1b;background:#fff}label{display:block;margin:.6rem 0;overflow-wrap:anywhere}input{width:1.1rem;height:1.1rem;margin-right:.6rem}button{font:inherit;font-weight:600;margin-top:1rem;padding:.7rem 1.4rem;border:0;border-radius:.5rem;background:#1b1b1b;color:#fff;cursor:pointer}button:focus-visible,input:focus-visible{outline:3px solid #6aa0ff;outline-offset:3px}</style>
<main>${body}</main></html>`;

const CHECKING = page('Checking', '<h1>Checking your sign-in</h1><p>This window closes by itself.</p>');
const MAX_FORM = 64 * 1024;

/**
 * The page with the button. It listens on this computer only and answers on a path of 32 random bytes: show the button, it was pressed, and which of the `others` (the sites that aren't
 * the app's, asked for at the press) the session is to be kept for too. None is unless the person ticks it by name. A press counts only from the page itself (`Origin`), and only at the
 * address it is served at (`Host`), so no site can press it, not even one whose name was pointed at this computer. It allows no other origin to read it (no CORS), and nothing may frame it.
 */
export async function serveButton(roleName: string, others: () => Promise<string[]>): Promise<ButtonPage> {
  const path = `/${randomBytes(32).toString('base64url')}`;
  const sitesPath = `${path}/sites`;
  const role = escaped(roleName);
  let press!: (how: { confirmed: string[] }) => void;
  let fail!: (err: unknown) => void;
  const pressed = new Promise<{ confirmed: string[] }>((resolve, reject) => { press = resolve; fail = reject; });
  /** Asked for once: what the person is shown is what they may tick. */
  let asked: Promise<string[]> | undefined;
  let origin = '';
  const server = http.createServer((req, res) => {
    const say = (status: number, body = ''): void => {
      res.writeHead(status, {
        'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'referrer-policy': 'same-origin',
        'content-security-policy': 'default-src \'none\'; style-src \'unsafe-inline\'; form-action \'self\'; frame-ancestors \'none\'; base-uri \'none\'',
      }).end(body);
    };
    const done = (confirmed: string[]): void => { res.once('finish', () => press({ confirmed })); say(200, CHECKING); };
    if (`http://${req.headers.host ?? ''}` !== origin || (req.url !== path && req.url !== sitesPath)) { req.resume(); return say(404); }
    if (req.method === 'GET' && req.url === path) {
      req.resume();
      return say(200, page(`Sign in as ${role}`, `<h1>Sign in as ${role}</h1><p>Sign in as ${role}, then press I’ve signed in. Hoʻike does not record what you type.</p><p>The app is on the first tab.</p><p>While this window is open, other programs on this computer could read your sign-in. Close any program you don’t trust before you sign in.</p><form method="post"><button>I’ve signed in</button></form>`));
    }
    if (req.method !== 'POST' || req.headers.origin !== origin) { req.resume(); return say(403); }
    if (req.url === path) {
      req.resume();
      asked ??= others();
      asked.then((sites) => { if (sites.length === 0) done([]); else say(200, sitesPage(role, sitesPath, sites)); }, (err: unknown) => { say(500, page('Not read', '<h1>Your sign-in could not be read</h1><p>This window closes by itself.</p>')); fail(err); });
      return;
    }
    if (asked === undefined) { req.resume(); return say(403); }
    const shown = asked;
    let form = '';
    req.setEncoding('utf8').on('data', (d: string) => { form += d; if (form.length > MAX_FORM) req.destroy(); }).on('end', () => {
      const ticked = new URLSearchParams(form).getAll('site');
      void shown.then((sites) => done(sites.filter((s) => ticked.includes(s))), () => say(403));
    });
  });
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  origin = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
  return {
    origin, address: `${origin}${path}`, pressed,
    close: async () => { server.closeAllConnections(); await new Promise<void>((resolve) => server.close(() => resolve())); },
  };
}

const sitesPage = (role: string, action: string, sites: readonly string[]): string => page('Other sites', `<h1>Keep other sites too?</h1>
<p>You were also on these sites. Hoʻike keeps nothing from them unless you tick them. Most apps need none.</p>
<p>Tick a site only if the app needs it to know who you are. Whatever you are signed in to there is then kept on this computer too, and used when Hoʻike works as ${role}.</p>
<form method="post" action="${action}">${sites.map((s) => `<label><input type="checkbox" name="site" value="${escaped(s)}">${escaped(s)}</label>`).join('')}<button>Continue</button></form>`);
