import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { serveButton, signInYourself, type ButtonPage, type OwnWindowRequest } from './own-window.js';

// The page with the button, and the window around a sign-in, with a stand-in for Chrome: a program that takes Chrome's flags and answers on its port as Chrome does. What is read out of
// a real one is in `own-window.integration.test.ts`.

interface Said { status: number; headers: http.IncomingHttpHeaders; body: string }
/** Plain HTTP, so a test can send any `Host` and `Origin`, as another program on the computer can. */
const send = (url: string, o: { method?: string; headers?: Record<string, string>; body?: string } = {}): Promise<Said> => new Promise((resolve, reject) => {
  http.request(url, { method: o.method ?? 'GET', headers: o.headers ?? {} }, (res) => {
    let body = '';
    res.on('data', (d: Buffer) => { body += d.toString(); }).on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
  }).on('error', reject).end(o.body);
});
const press = (address: string, body = ''): Promise<Said> => send(address, { method: 'POST', headers: { origin: new URL(address).origin }, body });

describe('the page with the button', () => {
  let button: ButtonPage;
  let others: string[];
  beforeEach(async () => { others = []; button = await serveButton('Leader <b>', async () => others); });
  afterEach(async () => { await button.close(); });
  const isPressed = (): Promise<boolean> => Promise.race([button.pressed.then(() => true), new Promise<boolean>((r) => { setTimeout(() => r(false), 50); })]);

  it('listens on this computer only, on a path nobody can guess, and says what to do in plain words', async () => {
    expect(button.address).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/[\w-]{43}$/);
    const { status, body } = await send(button.address);
    expect(status).toBe(200);
    expect(body).toContain('then press I’ve signed in. Hoʻike does not record what you type.');
    expect(body).toContain('Sign in as Leader &#60;b&#62;');
    expect(body).not.toContain('<b>');
  });

  it('allows no other origin to read it, and nothing to frame it', async () => {
    const { headers } = await send(button.address, { headers: { origin: 'https://evil.test' } });
    expect(Object.keys(headers).filter((h) => h.startsWith('access-control-'))).toEqual([]);
    expect(headers['content-security-policy']).toContain("frame-ancestors 'none'");
    expect(headers['cache-control']).toBe('no-store');
  });

  it('is pressed from the page itself, and from nowhere else', async () => {
    const { host } = new URL(button.address);
    const tries = [
      await send(button.address, { method: 'POST' }), await send(button.address, { method: 'POST', headers: { origin: 'https://evil.test' } }), await send(button.address, { method: 'POST', headers: { origin: 'null' } }),
      await send(button.address, { method: 'POST', headers: { origin: button.origin, host: `evil.test:${host.split(':')[1]!}` } }),
      await send(`${button.origin}/`, { method: 'POST', headers: { origin: button.origin } }), await send(button.address, { method: 'OPTIONS', headers: { origin: 'https://evil.test' } }),
    ];
    expect(tries.map((t) => t.status)).toEqual([403, 403, 403, 404, 404, 403]);
    expect(await isPressed()).toBe(false);
    expect((await press(button.address)).status).toBe(200);
    expect(await isPressed()).toBe(true);
    expect(await button.pressed).toEqual({ confirmed: [] });
  });

  it('says that other programs on this computer could read the sign-in meanwhile, and what to do', async () => {
    expect((await send(button.address)).body).toContain('While this window is open, other programs on this computer could read your sign-in. Close any program you don’t trust before you sign in.');
  });

  it('asks about each site that isn’t the app’s by name, and keeps only one that was ticked and that it asked about', async () => {
    others = ['https://accounts.google.com', 'https://books-idp.test'];
    // Nothing is confirmed before the button was pressed.
    expect((await press(`${button.address}/sites`, 'site=https%3A%2F%2Faccounts.google.com')).status).toBe(403);
    const { body } = await press(button.address);
    for (const site of others) expect(body).toContain(`<input type="checkbox" name="site" value="${site}">${site}`);
    expect(body).not.toContain('checked');
    expect(await isPressed()).toBe(false);
    expect((await send(`${button.address}/sites`, { method: 'POST', headers: { origin: 'https://evil.test' }, body: 'site=https%3A%2F%2Fbooks-idp.test' })).status).toBe(403);
    expect(await isPressed()).toBe(false);
    expect((await press(`${button.address}/sites`, 'site=https%3A%2F%2Fbooks-idp.test&site=https%3A%2F%2Fevil.test')).status).toBe(200);
    expect(await button.pressed).toEqual({ confirmed: ['https://books-idp.test'] });
  });
});

describe.skipIf(process.platform === 'win32')('the window', () => {
  let dir: string;
  let stop: AbortController;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'hoike-window-test-')); stop = new AbortController(); });
  afterEach(() => { stop.abort(); rmSync(dir, { recursive: true, force: true }); });

  /** `pages.json` in the test's folder is what the browser has open, once a test writes it. */
  const chrome = (): string => {
    const file = join(dir, 'chrome');
    writeFileSync(file, `#!${process.execPath}
const { existsSync, readFileSync, writeFileSync } = require('node:fs');
const dir = ${JSON.stringify(dir)};
const args = process.argv.slice(2);
const flag = (name) => args.find((a) => a.startsWith('--' + name + '=')).split('=').slice(1).join('=');
const port = Number(flag('remote-debugging-port'));
const asked = [];
require('node:http').createServer((req, res) => {
  asked.push(req.url);
  writeFileSync(dir + '/asked.json', JSON.stringify(asked));
  const open = existsSync(dir + '/pages.json') ? JSON.parse(readFileSync(dir + '/pages.json', 'utf8')) : args.filter((a) => !a.startsWith('--'));
  res.end(JSON.stringify(req.url === '/json/version' ? { webSocketDebuggerUrl: 'ws://127.0.0.1:' + port + '/devtools/browser/one' } : open.map((url) => ({ type: 'page', url }))));
}).listen(port, '127.0.0.1', () => {
  writeFileSync(dir + '/started.json', JSON.stringify({ args, env: Object.keys(process.env) }));
});
`);
    chmodSync(file, 0o755);
    return file;
  };
  const started = async (): Promise<{ args: string[]; env: string[] }> => {
    await vi.waitFor(() => expect(existsSync(join(dir, 'started.json'))).toBe(true), { timeout: 10_000 });
    return JSON.parse(readFileSync(join(dir, 'started.json'), 'utf8')) as { args: string[]; env: string[] };
  };
  const shows = (...urls: string[]): void => writeFileSync(join(dir, 'pages.json'), JSON.stringify(urls));
  const profileOf = (args: readonly string[]): string => args.find((a) => a.startsWith('--user-data-dir='))!.slice('--user-data-dir='.length);
  const open = (over: Partial<OwnWindowRequest> = {}): Promise<unknown> =>
    signInYourself({ chromePath: chrome(), address: 'http://localhost:3000/plans', roleName: 'Leader', appOrigins: ['http://localhost:3000'], env: { ...process.env, HOIKE_RUNNER_KEY: 'k' }, signal: stop.signal, waitMs: 60_000, ...over }).then(() => 'signed in', (e: Error) => e.message);

  it('is ordinary Chrome with an empty profile and a port, and no flag that tells a page a program drives it', async () => {
    const ended = open();
    const { args, env } = await started();
    expect(args.filter((a) => a.startsWith('--')).map((a) => a.split('=')[0])).toEqual(['--user-data-dir', '--remote-debugging-port', '--no-first-run', '--no-default-browser-check']);
    expect(args.find((a) => a.startsWith('--remote-debugging-port='))).not.toBe('--remote-debugging-port=0');
    expect(args.filter((a) => !a.startsWith('--'))).toEqual(['http://localhost:3000/plans', expect.stringMatching(/^http:\/\/127\.0\.0\.1:\d+\//)]);
    expect(env).not.toContain('HOIKE_RUNNER_KEY');
    stop.abort();
    expect(await ended).toBe('The sign-in was stopped, and nothing was kept.');
    expect(existsSync(profileOf(args))).toBe(false);
  }, 30_000);

  it('asks the browser only which pages are open while the person signs in', async () => {
    const ended = open();
    await started();
    shows('http://localhost:3000/plans', 'https://accounts.google.com/signin?email=x');
    await new Promise((r) => { setTimeout(r, 1_200); });
    stop.abort();
    await ended;
    const asked = JSON.parse(readFileSync(join(dir, 'asked.json'), 'utf8')) as string[];
    expect([...new Set(asked)]).toEqual(['/json/list']);
  }, 30_000);

  it('closed before the button is pressed, says so, keeps nothing and leaves no profile', async () => {
    const ended = open();
    const { args } = await started();
    await new Promise((r) => { setTimeout(r, 800); });
    // On a Mac the program goes on without a window.
    shows();
    expect(await ended).toMatch(/closed before “I’ve signed in” was pressed, so nothing was kept/);
    expect(existsSync(profileOf(args))).toBe(false);
  }, 30_000);

  it('left alone, closes by itself', async () => {
    expect(await open({ waitMs: 300 })).toMatch(/^Nobody pressed “I’ve signed in” within 0 minutes/);
  }, 30_000);

  it('that can’t be opened says so', async () => {
    expect(await open({ chromePath: join(dir, 'no-such-browser') })).toMatch(/^A browser window could not be opened on the runner’s computer/);
  }, 30_000);

  it('is known by the page with the button: another browser on the port, without that page, is not taken for it', async () => {
    shows('http://localhost:3000/plans', 'http://127.0.0.1:1/not-the-button');
    const ended = open();
    await started();
    await new Promise((r) => { setTimeout(r, 1_000); });
    const asked = JSON.parse(readFileSync(join(dir, 'asked.json'), 'utf8')) as string[];
    expect(new Set(asked)).toEqual(new Set(['/json/list']));
    stop.abort();
    expect(await ended).toBe('The sign-in was stopped, and nothing was kept.');
  }, 30_000);
});
