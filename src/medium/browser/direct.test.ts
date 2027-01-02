import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { directExec, messageFor, openWithHeaders, PACE_MS } from './direct.js';
import type { ExecFn, ExecOptions } from './cli.js';

// The direct way to agent-browser's daemon, against a stand-in daemon on a socket of its own. What it must never do: send what it does not know exactly, send a
// command twice, start a daemon, or talk to a daemon of another version.

describe('messageFor', () => {
  it('turns the commands a step is made of into the messages the command line sends', () => {
    expect(messageFor(['click', '@e3'])).toEqual({ action: 'click', selector: '@e3' });
    expect(messageFor(['fill', '#name', 'Kai'])).toEqual({ action: 'fill', selector: '#name', value: 'Kai' });
    expect(messageFor(['press', 'Enter'])).toEqual({ action: 'press', key: 'Enter' });
    expect(messageFor(['open', 'http://localhost:3000/'])).toEqual({ action: 'navigate', url: 'http://localhost:3000/' });
    expect(messageFor(['get', 'attr', '#a', 'href'])).toEqual({ action: 'getattribute', selector: '#a', attribute: 'href' });
    expect(messageFor(['network', 'requests', '--clear'])).toEqual({ action: 'requests', clear: true });
    expect(messageFor(['screenshot', '/tmp/x.png'])).toMatchObject({ action: 'screenshot', path: '/tmp/x.png', annotate: false });
  });

  it('leaves to the command line what it does not know for certain', () => {
    expect(messageFor([])).toBeUndefined();
    expect(messageFor(['open', 'localhost:3000'])).toBeUndefined(); // the command line completes the scheme
    expect(messageFor(['click', '@e3', '--new-tab'])).toBeUndefined(); // any flag
    expect(messageFor(['click', '--session-name', 'x'])).toBeUndefined();
    expect(messageFor(['click', ''])).toBeUndefined();
    expect(messageFor(['screenshot', 'relative.png'])).toBeUndefined();
    expect(messageFor(['screenshot', '--annotate', '/tmp/x.png'], true)).toBeUndefined(); // a batch reads its flags another way
    expect(messageFor(['wait', '2s'])).toBeUndefined();
    expect(messageFor(['get', 'constructor', '#a'])).toBeUndefined(); // not an own key of the table
    expect(messageFor(['close'])).toBeUndefined();
    expect(messageFor(['chat', 'hi'])).toBeUndefined();
  });
});

interface Daemon { received: Record<string, unknown>[]; close(): Promise<void>; }

/** A stand-in daemon: answers each line with `reply`, or holds it when `reply` returns undefined. */
async function daemon(socket: string, reply: (m: Record<string, unknown>) => Record<string, unknown> | undefined = () => ({ success: true, data: { ok: 1 } })): Promise<Daemon> {
  const received: Record<string, unknown>[] = [];
  const conns = new Set<net.Socket>();
  const server = net.createServer((c) => {
    conns.add(c);
    let buf = '';
    c.on('data', (d) => {
      buf += d.toString('utf8');
      const nl = buf.indexOf('\n');
      if (nl < 0) return;
      const m = JSON.parse(buf.slice(0, nl)) as Record<string, unknown>;
      received.push(m);
      const r = reply(m);
      if (r !== undefined) c.end(`${JSON.stringify({ id: m['id'], error: null, ...r })}\n`);
    });
    c.on('close', () => conns.delete(c));
  });
  await new Promise<void>((resolve) => server.listen(socket, resolve));
  return { received, close: () => new Promise((resolve) => { for (const c of conns) c.destroy(); server.close(() => resolve()); }) };
}

describe.skipIf(process.platform === 'win32')('directExec', () => {
  let dir: string;
  let env: NodeJS.ProcessEnv;
  let fallbackCalls: { args: string[]; opts?: ExecOptions }[];
  const fallback: ExecFn = async (_cmd, args, opts) => { fallbackCalls.push({ args, ...(opts ? { opts } : {}) }); return { stdout: '{"success":true,"data":"cli"}', exitCode: 0 }; };
  const opts = (more: Partial<ExecOptions> = {}): ExecOptions => ({ timeoutMs: 5_000, env, ...more });
  const version = (v: string): void => writeFileSync(join(dir, 's1.version'), v);

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'hoike-direct-'));
    env = { AGENT_BROWSER_SOCKET_DIR: dir };
    fallbackCalls = [];
  });
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

  it('asks a daemon of the known version directly, and answers as the command line does', async () => {
    version('0.45.1\n');
    const d = await daemon(join(dir, 's1.sock'));
    try {
      const res = await directExec(fallback)('agent-browser', ['--json', '--session', 's1', 'click', '@e2'], opts());
      expect(fallbackCalls).toEqual([]);
      expect(res.exitCode).toBe(0);
      expect(JSON.parse(res.stdout)).toEqual({ success: true, data: { ok: 1 }, error: null });
      expect(d.received).toHaveLength(1);
      expect(d.received[0]).toMatchObject({ action: 'click', selector: '@e2' });
    } finally { await d.close(); }
  });

  it('goes to the command line when there is no daemon yet (it starts the browser with its proxy and init script), and never starts one itself', async () => {
    const res = await directExec(fallback)('agent-browser', ['--json', '--session', 's1', 'open', 'http://localhost:3000/'], opts());
    expect(JSON.parse(res.stdout)).toMatchObject({ data: 'cli' });
    expect(fallbackCalls).toHaveLength(1);
  });

  it('goes to the command line when the daemon is of another version', async () => {
    version('0.29.1');
    const d = await daemon(join(dir, 's1.sock'));
    try {
      await directExec(fallback)('agent-browser', ['--json', '--session', 's1', 'click', '@e2'], opts());
      expect(fallbackCalls).toHaveLength(1);
      expect(d.received).toEqual([]);
    } finally { await d.close(); }
  });

  it('goes to the command line when the daemon died and left its files (the command line starts a new one, with the init script and the proxy of its environment)', async () => {
    version('0.45.1');
    writeFileSync(join(dir, 's1.sock'), ''); // a socket file nothing listens on
    const env2 = { ...env, AGENT_BROWSER_INIT_SCRIPTS: '/x/init.js' };
    const res = await directExec(fallback)('agent-browser', ['--json', '--session', 's1', 'click', '@e2'], { timeoutMs: 5_000, env: env2 });
    expect(res.exitCode).toBe(0);
    expect(fallbackCalls).toHaveLength(1);
    expect(fallbackCalls[0]!.opts?.env['AGENT_BROWSER_INIT_SCRIPTS']).toBe('/x/init.js');
  });

  it('starts no other browser for a daemon that died while the browser has a wall', async () => {
    version('0.45.1');
    writeFileSync(join(dir, 's1.sock'), '');
    const res = await directExec(fallback, () => false)('agent-browser', ['--json', '--session', 's1', 'open', 'http://localhost:3000/'], opts());
    expect(fallbackCalls).toEqual([]);
    expect(res.exitCode).toBe(1);
    expect(JSON.parse(res.stdout)).toMatchObject({ success: false, error: 'the browser went away' });
  });

  it('sends a command it does not know to the command line, and anything with a flag, and any session name it would have to build a path from', async () => {
    version('0.45.1');
    const d = await daemon(join(dir, 's1.sock'));
    try {
      const x = directExec(fallback);
      await x('agent-browser', ['--json', '--session', 's1', 'close'], opts());
      await x('agent-browser', ['--json', '--session', 's1', 'click', '@e2', '--new-tab'], opts());
      await x('agent-browser', ['--json', '--session', '../s1', 'click', '@e2'], opts());
      await x('agent-browser', ['--session', 's1', 'click', '@e2'], opts());
      await x('agent-browser', ['--json', '--session', 's1', 'click', '@e2']);
      await x('agent-browser', ['--json', '--session', 's1', 'click', '@e2'], { ...opts(), env: { ...env, HOIKE_AGENT_BROWSER_DIRECT: '0' } });
      expect(fallbackCalls).toHaveLength(6);
      expect(d.received).toEqual([]);
    } finally { await d.close(); }
  });

  it('never sends a command twice: an answer lost after sending is a failure, not a retry on the command line', async () => {
    version('0.45.1');
    let n = 0;
    const server = net.createServer((c) => { c.on('data', () => { n++; c.destroy(); }); });
    await new Promise<void>((resolve) => server.listen(join(dir, 's1.sock'), resolve));
    try {
      const res = await directExec(fallback)('agent-browser', ['--json', '--session', 's1', 'click', '@e2'], opts());
      expect(n).toBe(1);
      expect(fallbackCalls).toEqual([]);
      expect(res.exitCode).toBe(1);
      expect(JSON.parse(res.stdout)).toMatchObject({ success: false });
    } finally { await new Promise((resolve) => server.close(resolve)); }
  });

  it('runs a batch one message at a time, answers in the command line’s batch shape, and stops at the first failure with --bail', async () => {
    version('0.45.1');
    const d = await daemon(join(dir, 's1.sock'), (m) => (m['action'] === 'click' ? { success: false, data: null, error: 'no element' } : { success: true, data: m['action'] }));
    try {
      const commands = [['get', 'url'], ['click', '@e9'], ['get', 'title']];
      const res = await directExec(fallback)('agent-browser', ['--json', '--session', 's1', 'batch', '--bail'], opts({ input: JSON.stringify(commands) }));
      expect(res.exitCode).toBe(1);
      expect(JSON.parse(res.stdout)).toEqual([
        { command: ['get', 'url'], error: null, result: 'url', success: true },
        { command: ['click', '@e9'], error: 'no element', result: null, success: false },
      ]);
      expect(d.received.map((m) => m['action'])).toEqual(['url', 'click']);
    } finally { await d.close(); }
  });

  it('sends a whole batch to the command line when one of its commands is not known', async () => {
    version('0.45.1');
    const d = await daemon(join(dir, 's1.sock'));
    try {
      await directExec(fallback)('agent-browser', ['--json', '--session', 's1', 'batch'], opts({ input: JSON.stringify([['get', 'url'], ['scroll', 'down', '--smooth']]) }));
      expect(fallbackCalls).toHaveLength(1);
      expect(d.received).toEqual([]);
    } finally { await d.close(); }
  });

  it('stops at its time limit and when aborted, as the command line’s process would', async () => {
    version('0.45.1');
    const d = await daemon(join(dir, 's1.sock'), () => undefined);
    try {
      const x = directExec(fallback);
      const timed = await x('agent-browser', ['--json', '--session', 's1', 'get', 'url'], opts({ timeoutMs: 100 }));
      expect(timed).toMatchObject({ exitCode: 1, timedOut: true });
      const ac = new AbortController();
      setTimeout(() => ac.abort(), 50);
      const aborted = await x('agent-browser', ['--json', '--session', 's1', 'get', 'title'], opts({ signal: ac.signal }));
      expect(aborted).toMatchObject({ exitCode: 1, aborted: true });
      expect(fallbackCalls).toEqual([]);
    } finally { await d.close(); }
  });

  it('opens an address with headers through the daemon only: with none of the known version it sends nothing, and never goes to the command line', async () => {
    const value = `${'bypass'}-4f1c-value`;
    const go = () => openWithHeaders({ session: 's1', env, url: 'https://preview.test/', headers: { 'x-open': value }, timeoutMs: 5_000 });
    const said = () => go().then(() => 'opened', (e: Error) => { expect(String(e.stack) + JSON.stringify(e)).not.toContain(value); return e.name; });
    expect(await said()).toBe('HeadersUnsupportedError'); // no daemon
    let answer: Record<string, unknown> = { success: true, data: {} };
    const d = await daemon(join(dir, 's1.sock'), () => answer);
    try {
      version('0.29.1');
      expect(await said()).toBe('HeadersUnsupportedError');
      expect(d.received).toEqual([]);
      version('0.45.1');
      expect(await said()).toBe('opened');
      expect(d.received).toEqual([{ id: expect.any(String), action: 'navigate', url: 'https://preview.test/', headers: { 'x-open': value } }]);
      // What the browser says of a failure may repeat what it was sent, so it is not passed on.
      answer = { success: false, error: `could not open with ${value}` };
      expect(await said()).toBe('DidNotOpenError');
      // Only the code of a network error is, and that the browser gave up waiting.
      const words = () => go().catch((e: Error) => e.message);
      answer = { success: false, error: `Navigation failed: net::ERR_CONNECTION_REFUSED with ${value}` };
      expect(await words()).toBe('the address did not open: net::ERR_CONNECTION_REFUSED');
      answer = { success: false, error: `Operation timed out. ${value}` };
      expect(await said()).toBe('AgentBrowserTimeoutError');
      expect(fallbackCalls).toEqual([]);
    } finally { await d.close(); }
  });

  it('leaves the page a moment after something changed it before the next read, as the command line’s own wait did', async () => {
    version('0.45.1');
    const d = await daemon(join(dir, 's1.sock'));
    try {
      const x = directExec(fallback);
      await x('agent-browser', ['--json', '--session', 's1', 'click', '@e1'], opts());
      const t = Date.now();
      await x('agent-browser', ['--json', '--session', 's1', 'snapshot'], opts());
      expect(Date.now() - t).toBeGreaterThanOrEqual(PACE_MS - 20);
    } finally { await d.close(); }
  });
});
