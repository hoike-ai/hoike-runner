import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { appAnswers, findAgentBrowser, findChrome, readStartOptions, waitForApp, type Machine } from './preflight.js';

const KEY = 'hoike_rnk_madeUpKey0123456789';
const args = ['--hoike', 'https://hoike.example.com', '--app', 'http://localhost:3000'];
const env = { HOIKE_RUNNER_KEY: KEY };

const problem = (argv: string[], e: NodeJS.ProcessEnv, read?: (p: string) => string): string => {
  try { readStartOptions(argv, e, read); } catch (err) { return (err as Error).message; }
  throw new Error('it was accepted');
};

describe('what start is given', () => {
  it('takes the key from the environment', () => {
    expect(readStartOptions(args, env)).toEqual({ config: { url: 'https://hoike.example.com', key: KEY, keyType: 'customer', concurrency: 1 }, app: new URL('http://localhost:3000') });
  });
  it('takes the key from a file', () => {
    const got = readStartOptions(args, { HOIKE_RUNNER_KEY_FILE: '/k' }, (p) => (p === '/k' ? `${KEY}\n` : ''));
    expect(got.config.key).toBe(KEY);
  });
  it('takes the addresses from the environment too, and --flag=value', () => {
    expect(readStartOptions(['--app=http://127.0.0.1:5173'], { ...env, HOIKE_URL: 'https://h.example.com/' }).config.url).toBe('https://h.example.com');
  });
  it('takes --watch, which says nothing of the product', () => {
    expect(readStartOptions(['--watch', ...args, '--watch'], env)).toEqual(readStartOptions(args, env));
    expect(problem([...args, '--watch=0.0.0.0'], env)).toMatch(/only --hoike, --app and --watch/);
  });
  it('is always a customer’s runner', () => {
    expect(readStartOptions(args, { ...env, HOIKE_RUNNER_TYPE: 'hosted', HOIKE_EGRESS_PROXY: 'http://p:1' }).config.keyType).toBe('customer');
  });

  it('says there is no key', () => {
    expect(problem(args, {})).toMatch(/No runner key.*HOIKE_RUNNER_KEY.*HOIKE_RUNNER_KEY_FILE/);
  });
  it('says the key file is missing', () => {
    expect(problem(args, { HOIKE_RUNNER_KEY_FILE: '/nope' }, () => { throw Object.assign(new Error(), { code: 'ENOENT' }); })).toMatch(/\/nope is missing/);
  });
  it('says which address is missing', () => {
    expect(problem(['--hoike', 'https://h.example.com'], env)).toMatch(/--app/);
    expect(problem(['--app', 'http://localhost:3000'], env)).toMatch(/--hoike/);
    expect(problem(['--hoike', 'https://h.example.com', '--app', 'localhost'], env)).toMatch(/--app.*http/);
    expect(problem(['--hoike', 'nope', '--app', 'http://localhost:3000'], env)).toMatch(/--hoike.*http/);
  });
  it('sends the key over plain http only to this computer', () => {
    expect(problem(['--hoike', 'http://hoike.example.com', '--app', 'http://localhost:3000'], env)).toMatch(/https/);
    expect(readStartOptions(['--hoike', 'http://127.0.0.1:8787', '--app', 'http://localhost:3000'], env).config.url).toBe('http://127.0.0.1:8787');
  });

  // Every way a key can land in the wrong place; none of the messages may repeat it.
  it.each<[string, string[], NodeJS.ProcessEnv]>([
    ['as an argument', [...args, KEY], env],
    ['as a flag', [...args, `--key=${KEY}`], {}],
    ['as the key file’s path', args, { HOIKE_RUNNER_KEY_FILE: KEY }],
    ['as the app address', ['--hoike', 'https://h.example.com', '--app', KEY], env],
    ['as the Hoʻike address', ['--hoike', KEY, '--app', 'http://localhost:3000'], env],
    ['both ways at once', args, { ...env, HOIKE_RUNNER_KEY_FILE: '/k' }],
    ['cut short', args, { HOIKE_RUNNER_KEY: 'hoike_rnk_short' }],
  ])('never prints a key given %s', (_name, argv, e) => {
    const said = problem(argv, e, () => { throw Object.assign(new Error(), { code: 'ENOENT' }); });
    expect(said).not.toMatch(/hoike_rnk_(madeUp|short)/);
  });
});

const machine = (over: Partial<Machine> & { files?: string[] }): Machine => ({
  platform: 'darwin', env: { PATH: '/bin-a:/bin-b' }, home: '/home/me',
  isProgram: (p) => (over.files ?? []).includes(p),
  versionOf: async () => undefined,
  ...over,
});

describe('finding Chrome', () => {
  it.each<[NodeJS.Platform, string]>([
    ['darwin', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'],
    ['darwin', '/home/me/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'],
    ['darwin', '/Applications/Chromium.app/Contents/MacOS/Chromium'],
    ['linux', '/bin-b/google-chrome'],
    ['linux', '/bin-a/chromium'],
  ])('%s: %s', (platform, path) => {
    expect(findChrome(machine({ platform, files: [path] }))).toEqual({ ok: true, path });
  });
  it('Windows, under Program Files', () => {
    const got = findChrome(machine({ platform: 'win32', env: { ProgramFiles: 'C:\\Program Files' }, isProgram: (p) => p.startsWith('C:\\Program Files') && p.endsWith('chrome.exe') }));
    expect(got.ok).toBe(true);
  });
  it('uses the one it is told to', () => {
    expect(findChrome(machine({ env: { CHROME_PATH: '/opt/c' }, files: ['/opt/c'] }))).toEqual({ ok: true, path: '/opt/c' });
  });
  it('does not fall back from one it is told to use and cannot find', () => {
    const got = findChrome(machine({ env: { CHROME_PATH: '/opt/c' }, files: ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'] }));
    expect(got).toEqual({ ok: false, problem: expect.stringMatching(/CHROME_PATH.*\/opt\/c/) });
  });
  it.each<NodeJS.Platform>(['darwin', 'linux', 'win32'])('says how to get it on %s', (platform) => {
    expect(findChrome(machine({ platform }))).toEqual({ ok: false, problem: expect.stringMatching(/Chrome isn’t installed[\s\S]*(google\.com\/chrome|install chromium)[\s\S]*again/) });
  });
});

describe('finding agent-browser', () => {
  it('accepts the pinned version', async () => {
    expect(await findAgentBrowser(machine({ versionOf: async () => 'agent-browser 0.45.1' }))).toEqual({ ok: true });
  });
  it('says how to get it when it is not there', async () => {
    expect(await findAgentBrowser(machine({}))).toEqual({ ok: false, problem: expect.stringContaining('npm install -g agent-browser@0.45.1') });
  });
  it.each(['agent-browser 0.27.0', 'agent-browser 0.45.10', 'agent-browser 10.45.1'])('refuses %s, naming both versions', async (says) => {
    expect(await findAgentBrowser(machine({ versionOf: async () => says }))).toEqual({ ok: false, problem: expect.stringMatching(/needs agent-browser 0\.45\.1.*found/) });
  });
});

describe('checking that the app answers', () => {
  const servers: Server[] = [];
  afterEach(() => { for (const s of servers.splice(0)) { s.closeAllConnections(); s.close(); } });
  const listen = (handler: Parameters<typeof createServer>[1], port = 0): Promise<URL> => new Promise((resolve) => {
    const s = createServer(handler);
    servers.push(s);
    s.listen(port, '127.0.0.1', () => resolve(new URL(`http://127.0.0.1:${String((s.address() as AddressInfo).port)}`)));
  });

  it.each([200, 302, 401, 404, 500])('an answer of %i is an answer', async (status) => {
    const app = await listen((_req, res) => { res.writeHead(status, { location: 'http://192.0.2.1/' }).end(); });
    expect(await appAnswers(app)).toEqual({ ok: true });
  });
  it('nothing listening', async () => {
    const app = await listen((_req, res) => res.end());
    await new Promise<void>((r) => servers.pop()!.close(() => r()));
    expect(await appAnswers(app)).toEqual({ ok: false, problem: `Nothing is answering at ${app.origin}. Is your app running, on that port?` });
  });
  it('listening, and silent', async () => {
    const app = await listen(() => undefined);
    expect(await appAnswers(app, { timeoutMs: 200 })).toEqual({ ok: false, problem: expect.stringMatching(/did not answer within/) });
  });
  it('a name that does not exist', async () => {
    const fail = (async () => { throw new TypeError('fetch failed', { cause: { code: 'ENOTFOUND' } }); }) as typeof fetch;
    expect(await appAnswers(new URL('http://app.invalid'), { fetch: fail })).toEqual({ ok: false, problem: expect.stringMatching(/can’t find app\.invalid/) });
  });
  it('a certificate that is not trusted', async () => {
    const fail = (async () => { throw new TypeError('fetch failed', { cause: { code: 'DEPTH_ZERO_SELF_SIGNED_CERT' } }); }) as typeof fetch;
    expect(await appAnswers(new URL('https://localhost:3443'), { fetch: fail })).toEqual({ ok: false, problem: expect.stringMatching(/certificate/) });
  });

  it('waits for an app that is started later, and says what is wrong once', async () => {
    const said: string[] = [];
    let calls = 0;
    const ok = await waitForApp(new URL('http://localhost:3000'), {
      signal: new AbortController().signal, log: (l) => said.push(l), sleep: async () => undefined,
      check: async () => (++calls < 4 ? { ok: false, problem: 'Nothing is answering.' } : { ok: true }),
    });
    expect(ok).toBe(true);
    expect(calls).toBe(4);
    expect(said).toEqual(['Nothing is answering. No work will start until it answers; I’ll keep checking. Press Ctrl+C to stop.', 'Your app is answering at http://localhost:3000.']);
  });
  it('says nothing when the app is already there', async () => {
    const said: string[] = [];
    await waitForApp(new URL('http://localhost:3000'), { signal: new AbortController().signal, log: (l) => said.push(l), check: async () => ({ ok: true }) });
    expect(said).toEqual([]);
  });
  it('stops waiting when the runner is stopped', async () => {
    const abort = new AbortController();
    expect(await waitForApp(new URL('http://localhost:3000'), { signal: abort.signal, log: () => undefined, sleep: async () => { abort.abort(); }, check: async () => ({ ok: false, problem: 'x' }) })).toBe(false);
  });
});
