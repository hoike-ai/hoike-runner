import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';

// An app that signs people in at a provider with an address of its own, and the provider's page, which stands in for an identity provider's or Google's. While a person is `here` the provider's page
// sends them back signed in, as when they typed what it asks. With nobody here it only shows its form.

export interface ProviderApp {
  app: string;
  provider: string;
  /** Is there a person at the window? */
  here: boolean;
  /** The sessions the app knows. */
  sessions: Set<string>;
  close(): Promise<void>;
}

const html = (body: string): string => `<!doctype html><title>Books</title><main>${body}</main>`;

export async function providerApp(): Promise<ProviderApp> {
  const codes = new Set<string>();
  const listen = async (host: string, handler: http.RequestListener): Promise<{ server: http.Server; origin: string }> => {
    const server = http.createServer(handler);
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    return { server, origin: `http://${host}:${String((server.address() as AddressInfo).port)}` };
  };
  const page = (res: http.ServerResponse, body: string): void => { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(html(body)); };
  const go = (res: http.ServerResponse, to: string, cookie?: string): void => { res.writeHead(302, { location: to, ...(cookie !== undefined ? { 'set-cookie': cookie } : {}) }).end(); };

  const it: ProviderApp = { app: '', provider: '', here: false, sessions: new Set(), close: async () => undefined };
  // Two names of this computer, so that a cookie of one is never sent to the other.
  const provider = await listen('127.0.0.1', (_req, res) => {
    if (!it.here) return page(res, '<h1>Sign in to Books</h1><label>Email <input></label>');
    const code = randomBytes(8).toString('hex');
    codes.add(code);
    // The page is there for a moment, as one that a person types in is.
    page(res, `<h1>Sign in to Books</h1><script>setTimeout(() => { location.href = '${it.app}/callback?code=${code}'; }, 1500);</script>`);
  });
  const app = await listen('localhost', (req, res) => {
    const url = new URL(req.url ?? '/', 'http://app');
    if (url.pathname === '/callback' && codes.delete(url.searchParams.get('code') ?? '')) {
      const sid = randomBytes(24).toString('hex');
      it.sessions.add(sid);
      return go(res, '/plans', `sid=${sid}; Path=/; HttpOnly`);
    }
    const sid = /(?:^|; )sid=(\w+)/.exec(req.headers.cookie ?? '')?.[1];
    return sid !== undefined && it.sessions.has(sid) ? page(res, '<h1>Hello Leader</h1>') : go(res, `${it.provider}/authorize`);
  });
  it.app = app.origin;
  it.provider = provider.origin;
  it.close = async () => { for (const { server } of [app, provider]) { server.closeAllConnections(); await new Promise<void>((r) => server.close(() => r())); } };
  return it;
}

/**
 * Chrome with no window, for a test. Without a window it opens one address only, so the page with the button, the last one it is given, is opened through its port once it runs. Then the
 * flags are written down, and `buttonAddress` answers that page.
 */
export function headlessChrome(chrome: string, dir: string): { path: string; flags(): string[]; buttonAddress(): string | undefined } {
  const path = join(dir, 'chrome');
  const said = join(dir, 'flags');
  writeFileSync(path, `#!${process.execPath}
const { renameSync, writeFileSync } = require('node:fs');
const args = process.argv.slice(2);
const button = args.at(-1);
const port = args.find((a) => a.startsWith('--remote-debugging-port=')).split('=')[1];
require('node:child_process').spawn(${JSON.stringify(chrome)}, ['--headless=new', ...args.slice(0, -1)], { stdio: 'ignore' }).on('exit', () => process.exit());
const open = () => fetch('http://127.0.0.1:' + port + '/json/new?' + button, { method: 'PUT' }).then(() => {
  writeFileSync(${JSON.stringify(`${said}.new`)}, args.join('\\n'));
  renameSync(${JSON.stringify(`${said}.new`)}, ${JSON.stringify(said)});
}, () => setTimeout(open, 100));
open();
`);
  chmodSync(path, 0o755);
  const flags = (): string[] => (existsSync(said) ? readFileSync(said, 'utf8').split('\n') : []);
  return { path, flags, buttonAddress: () => flags().at(-1) };
}

const post = (address: string, body = ''): Promise<{ status: number; body: string }> => new Promise((resolve, reject) => {
  http.request(address, { method: 'POST', headers: { origin: new URL(address).origin, 'content-type': 'application/x-www-form-urlencoded' } }, (res) => {
    let said = '';
    res.setEncoding('utf8').on('data', (d: string) => { said += d; }).on('end', () => resolve({ status: res.statusCode ?? 0, body: said }));
  }).on('error', reject).end(body);
});

/** Presses the button as its own page does, and where that then asks about other sites, ticks `ticked` and goes on. Answers the sites it asked about. */
export async function pressButton(address: string, ticked: readonly string[] = []): Promise<string[]> {
  const first = await post(address);
  if (first.status !== 200) throw new Error(`the button answered ${String(first.status)}`);
  const offered = [...first.body.matchAll(/name="site" value="([^"]+)"/g)].map((m) => m[1]!);
  if (offered.length > 0) {
    const second = await post(`${address}/sites`, new URLSearchParams(ticked.map((s): [string, string] => ['site', s])).toString());
    if (second.status !== 200) throw new Error(`the page about other sites answered ${String(second.status)}`);
  }
  return offered;
}
