import { randomBytes } from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { CONTRACT_VERSION, type Job } from '../contract/index.js';
import { readOnlyRules } from '../contract/safety.js';

// An app that keeps its sign-in as Firebase does, in IndexedDB and nowhere else, and an auth server beside it (a site of its own) that behaves as Supabase and Auth0 do: a refresh token
// works once, and using one again ends the session. The app uses its token each time a page opens.

export const EMAIL = 'owner@books.test';
export const PASSWORD = 'correct-horse/9 &c';

const APP = (auth: string): string => `<!doctype html><title>Books</title><main id="m">Loading</main><script>
const main = document.getElementById('m');
const answer = (r) => new Promise((yes, no) => { r.onsuccess = () => yes(r.result); r.onerror = () => no(r.error); });
const store = async (mode) => {
  const open = indexedDB.open('auth-local', 1);
  open.onupgradeneeded = () => open.result.createObjectStore('users', { keyPath: 'key' });
  return (await answer(open)).transaction('users', mode).objectStore('users');
};
const keep = async (user) => answer((await store('readwrite')).put({ key: 'user', user, since: new Date() }));
const ask = async (path, body) => { const r = await fetch('${auth}' + path, { method: 'POST', body: JSON.stringify(body) }); return r.ok ? r.json() : undefined; };
const signInPage = () => {
  main.innerHTML = '<h1>Sign in</h1><label>Email <input id="e"></label><label>Password <input id="p" type="password"></label><button id="b">Sign in</button>';
  document.getElementById('b').onclick = async () => {
    const user = await ask('/password', { email: document.getElementById('e').value, password: document.getElementById('p').value });
    if (user === undefined) return;
    if (location.search === '?locked') user.lock = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt']);
    await keep(user);
    main.innerHTML = '<h1>Hello ' + user.name + '</h1>';
  };
};
(async () => {
  const had = await answer((await store('readonly')).get('user'));
  if (had === undefined) return signInPage();
  const user = await ask('/refresh', { refresh: had.user.refresh });
  if (user === undefined) return signInPage();
  await keep(user);
  main.innerHTML = '<h1>Hello ' + user.name + '</h1><p>since ' + (had.since instanceof Date) + '</p>';
})();
</script>`;

export interface LastingApp {
  /** The app's origin, and its auth server's. */
  app: string;
  auth: string;
  /** What the auth server was asked, in order: `password`, `refresh`, and `reused` for a token that was used before. */
  asked: string[];
  close(): Promise<void>;
}

export async function lastingApp(): Promise<LastingApp> {
  const asked: string[] = [];
  let current: string | undefined;
  const user = (): string => { current = randomBytes(24).toString('hex'); return JSON.stringify({ name: 'owner', refresh: current }); };
  const listen = async (handler: http.RequestListener): Promise<{ server: http.Server; origin: string }> => {
    const server = http.createServer(handler);
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    return { server, origin: `http://localhost:${String((server.address() as AddressInfo).port)}` };
  };
  const auth = await listen((req, res) => {
    let body = '';
    req.on('data', (d: Buffer) => { body += d.toString(); }).on('end', () => {
      const said = (status: number, text = ''): void => { res.writeHead(status, { 'access-control-allow-origin': '*', 'content-type': 'application/json' }).end(text); };
      const sent = (body === '' ? {} : JSON.parse(body)) as { email?: string; password?: string; refresh?: string };
      if (req.url === '/password') {
        asked.push('password');
        return sent.email === EMAIL && sent.password === PASSWORD ? said(200, user()) : said(401);
      }
      if (sent.refresh !== undefined && sent.refresh === current) { asked.push('refresh'); return said(200, user()); }
      asked.push('reused');
      current = undefined;
      said(401);
    });
  });
  const app = await listen((_req, res) => { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(APP(auth.origin)); });
  return {
    app: app.origin, auth: auth.origin, asked,
    close: async () => { for (const { server } of [app, auth]) { server.closeAllConnections(); await new Promise<void>((r) => server.close(() => r())); } },
  };
}

/** A read-only journey of the app as its owner: it opens the app once more, signed in. */
export const lastingJob = (a: LastingApp, id: string, from = '/'): Job => ({
  contract: CONTRACT_VERSION, jobId: id, leaseId: 'lease_1', kind: 'journey', capture: 'light', maxSeconds: 100, secrets: ['owner_email', 'owner_password'],
  target: { product: { id: 'books' }, environment: { id: 'e', name: 'staging' }, baseUrl: `${a.app}/`, baseUrls: { web: `${a.app}/` }, allowedOrigins: [a.app], refusedHosts: [] },
  signIn: {
    how: 'recipe', role: 'owner', origins: [a.auth], doneWhen: [{ kind: 'text', contains: 'Hello owner' }],
    steps: [
      { event: { kind: 'navigate', payload: from } }, { event: { kind: 'fill', payload: '{{secret.owner_email}}' }, targetName: 'Email' },
      { event: { kind: 'fill', payload: '{{secret.owner_password}}' }, targetName: 'Password' }, { event: { kind: 'click' }, targetName: 'Sign in', locator: { role: 'button' } },
    ],
  },
  safety: { writes: 'none', rules: readOnlyRules([a.app]) }, browser: { device: 'Desktop' },
  work: { journeyId: 'j', name: 'Look', role: 'owner', window: {}, templates: { tag: 'hk000001' }, checks: [], steps: [{ id: 's1', event: { kind: 'navigate', payload: '/' }, checks: [{ kind: 'text', contains: 'Hello owner' }] }] },
} as unknown as Job);
