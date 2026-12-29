import { describe, it, expect } from 'vitest';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { assertAllowedArgs, assertRawAllowed, AgentBrowserCli, AgentBrowserError, AgentBrowserRefusedError, AgentBrowserTimeoutError, ALLOWED_VERBS, DENIED_FLAGS, VIEWPORT_PROBE, scrubbedEnv, type ExecFn } from './cli.js';

const okExec = (payload: unknown): ExecFn =>
  async () => ({ stdout: JSON.stringify({ success: true, data: payload, error: null }), exitCode: 0 });

describe('AgentBrowserCli', () => {
  it('passes --json and --session and returns data on success', async () => {
    const calls: string[][] = [];
    const exec: ExecFn = async (_cmd, args) => {
      calls.push(args);
      return { stdout: JSON.stringify({ success: true, data: { url: '/x' }, error: null }), exitCode: 0 };
    };
    const cli = new AgentBrowserCli({ session: 'sess-1', exec });
    const data = await cli.run<{ url: string }>(['get', 'url']);
    expect(data).toEqual({ url: '/x' });
    expect(calls[0]).toEqual(['--json', '--session', 'sess-1', 'get', 'url']);
  });

  it('throws AgentBrowserError with the cli error on success:false', async () => {
    const exec: ExecFn = async () => ({
      stdout: JSON.stringify({ success: false, data: null, error: 'Unknown ref: e1' }), exitCode: 0,
    });
    const cli = new AgentBrowserCli({ session: 's', exec });
    await expect(cli.run(['click', '@e1'])).rejects.toBeInstanceOf(AgentBrowserError);
    await expect(cli.run(['click', '@e1'])).rejects.toThrow(/Unknown ref/);
  });

  it('throws on a non-zero exit code', async () => {
    const exec: ExecFn = async () => ({ stdout: '', exitCode: 1 });
    const cli = new AgentBrowserCli({ session: 's', exec });
    await expect(cli.run(['open', 'x'])).rejects.toThrow(/exit code 1/);
  });

  it('returns parsed data for a snapshot-shaped payload', async () => {
    const cli = new AgentBrowserCli({ session: 's', exec: okExec({ origin: '/p', refs: {}, snapshot: '' }) });
    const data = await cli.run<{ origin: string }>(['snapshot', '-i']);
    expect(data.origin).toBe('/p');
  });

  it('throws on unparseable output', async () => {
    const exec: ExecFn = async () => ({ stdout: 'not json', exitCode: 0 });
    const cli = new AgentBrowserCli({ session: 's', exec });
    await expect(cli.run(['get', 'url'])).rejects.toThrow(/unparseable output \(8 characters\)$/); // never the output: it can be the page's own text. And a real verb: 'x' is now refused by the allowlist
  });
});

describe('AgentBrowserCli allowlist', () => {
  const spy = () => {
    const calls: string[][] = [];
    const exec: ExecFn = async (_c, args) => {
      calls.push(args);
      return { stdout: JSON.stringify({ success: true, data: {}, error: null }), exitCode: 0 };
    };
    return { calls, cli: new AgentBrowserCli({ session: 's', exec }) };
  };

  it('AgentBrowserCli refuses chat and every denied verb and flag', async () => {
    const { calls, cli } = spy();
    // chat is agent-browser's built-in LLM client: Hoʻike calls no model.
    for (const verb of ['chat', 'dashboard', 'inspect', 'stream', 'connect', 'auth', 'record', 'upload', 'download', 'clipboard', 'install', 'batch', 'upgrade', 'skills', 'profiles']) {
      await expect(cli.run([verb, 'x']), verb).rejects.toBeInstanceOf(AgentBrowserRefusedError);
    }
    for (const flag of ['--model', '--provider', '--cdp', '--auto-connect', '--profile', '--state', '--session-name', '--session', '--executable-path', '--extension', '--args', '--init-script', '--proxy']) {
      await expect(cli.run(['open', 'https://x.test', flag, 'v']), flag).rejects.toBeInstanceOf(AgentBrowserRefusedError);
      await expect(cli.run(['fill', '@e1', `${flag}=v`]), `${flag}=`).rejects.toBeInstanceOf(AgentBrowserRefusedError);
    }
    await expect(cli.run(['--cdp', '9222', 'open', 'x'])).rejects.toBeInstanceOf(AgentBrowserRefusedError);
    await expect(cli.run([])).rejects.toBeInstanceOf(AgentBrowserRefusedError);
    // Nothing was spawned for any of them.
    expect(calls).toEqual([]);
    for (const f of ['--model', '--provider', '--cdp', '--auto-connect', '--profile', '--state', '--session-name']) expect(DENIED_FLAGS).toContain(f);
    expect(ALLOWED_VERBS.has('chat')).toBe(false);
  });

  it('lets every verb Hoʻike uses through, with the flags it uses', async () => {
    const { calls, cli } = spy();
    const used = [
      ['open', 'https://x.test'], ['snapshot'], ['get', 'url'], ['click', '@e1'], ['fill', '@e1', 'text'], ['type', '@e1', 'text'], ['press', 'Enter'],
      ['select', '@e1', 'A'], ['check', '@e1'], ['uncheck', '@e1'], ['focus', '@e1'], ['hover', '@e1'], ['scroll', 'down'], ['back'], ['forward'],
      ['set', 'device', 'iPhone 15'], ['set', 'viewport', '360', '640', '2'], ['set', 'headers', '{}'], ['network', 'har', 'start'],
      ['network', 'route', 'https://x.test/api/*', '--abort'], ['screenshot', '--annotate', '/tmp/a.png'], ['console', '--clear'], ['errors', '--clear'],
      ['cookies', 'set', 'a', 'b', '--url', 'https://x.test', '--httpOnly'], ['storage', 'local'], ['find', 'label', 'Title', 'fill', 'x'], ['is', 'visible', '#a'], ['network', 'requests', '--clear'], ['close'],
    ];
    for (const args of used) await cli.run(args);
    expect(calls).toHaveLength(used.length);
    expect(calls[0]).toEqual(['--json', '--session', 's', 'open', 'https://x.test']);
  });

  it('refuses page script unless the CLI allows it, apart from the fixed viewport probe', async () => {
    const { calls, cli } = spy();
    await expect(cli.run(['eval', 'alert(1)'])).resolves.toBeDefined(); // adapters (sign-in) build their CLI with the default
    await expect(cli.run(['wait', '--fn', 'window.Auth.loaded'])).resolves.toBeDefined();
    expect(calls).toHaveLength(2);

    const exec: ExecFn = async () => ({ stdout: JSON.stringify({ success: true, data: {}, error: null }), exitCode: 0 });
    const driverCli = new AgentBrowserCli({ session: 's', exec, allowEval: false });
    await expect(driverCli.run(['eval', 'document.cookie'])).rejects.toBeInstanceOf(AgentBrowserRefusedError);
    await expect(driverCli.run(['wait', '--fn', 'true'])).rejects.toBeInstanceOf(AgentBrowserRefusedError);
    await expect(driverCli.run(['eval', VIEWPORT_PROBE])).resolves.toBeDefined();
    await expect(driverCli.run(['eval', VIEWPORT_PROBE, 'extra'])).rejects.toBeInstanceOf(AgentBrowserRefusedError);
  });

  it('AgentBrowserCli strips AGENT_BROWSER_SESSION_NAME, STATE, PROFILE and AI_GATEWAY from the child env', async () => {
    let seen: NodeJS.ProcessEnv | undefined;
    const exec: ExecFn = async (_c, _a, opts) => {
      seen = opts?.env;
      return { stdout: JSON.stringify({ success: true, data: {}, error: null }), exitCode: 0 };
    };
    const base = {
      PATH: '/bin', CHROME_PATH: '/chrome', AGENT_BROWSER_EXECUTABLE_PATH: '/chrome',
      AGENT_BROWSER_SESSION_NAME: 'x', AGENT_BROWSER_STATE: '/s.json', AGENT_BROWSER_PROFILE: '/p', AGENT_BROWSER_AUTO_CONNECT: '1',
      AI_GATEWAY_API_KEY: 'k', AI_GATEWAY_MODEL: 'm',
    };
    await new AgentBrowserCli({ session: 's', exec, env: base }).run(['get', 'url']);
    expect(seen).toEqual({ PATH: '/bin', CHROME_PATH: '/chrome', AGENT_BROWSER_EXECUTABLE_PATH: '/chrome' });
    expect(base.AGENT_BROWSER_SESSION_NAME).toBe('x'); // the caller's env is not mutated
    expect(Object.keys(scrubbedEnv(base))).not.toContain('AI_GATEWAY_API_KEY');
  });

  it('also strips every other AGENT_BROWSER_* setting that would load a config, extensions, a proxy, init scripts or file access, and keeps the allowed-domains list', async () => {
    const base = {
      PATH: '/bin', AGENT_BROWSER_EXECUTABLE_PATH: '/chrome', AGENT_BROWSER_ALLOWED_DOMAINS: 'staging.example.test',
      AGENT_BROWSER_CONFIG: '/c.json', AGENT_BROWSER_ARGS: '--no-sandbox', AGENT_BROWSER_INIT_SCRIPTS: '/i.js', AGENT_BROWSER_EXTENSIONS: '/e', AGENT_BROWSER_PROXY: 'http://p', AGENT_BROWSER_PROXY_BYPASS: 'x',
      AGENT_BROWSER_ACTION_POLICY: '/a.json', AGENT_BROWSER_ALLOW_FILE_ACCESS: '1', AGENT_BROWSER_DOWNLOAD_PATH: '/d', AGENT_BROWSER_SCREENSHOT_DIR: '/s', AGENT_BROWSER_ENGINE: 'x', AGENT_BROWSER_CDP: '9222',
    };
    expect(scrubbedEnv(base)).toEqual({ PATH: '/bin', AGENT_BROWSER_EXECUTABLE_PATH: '/chrome', AGENT_BROWSER_ALLOWED_DOMAINS: 'staging.example.test' });
  });

  it('passes the per-command timeout (30 s by default) to the exec', async () => {
    const seen: number[] = [];
    const exec: ExecFn = async (_c, _a, opts) => {
      seen.push(opts!.timeoutMs);
      return { stdout: JSON.stringify({ success: true, data: {}, error: null }), exitCode: 0 };
    };
    await new AgentBrowserCli({ session: 's', exec }).run(['get', 'url']);
    await new AgentBrowserCli({ session: 's', exec, timeoutMs: 1234 }).run(['get', 'url']);
    expect(seen).toEqual([30_000, 1234]);
  });

  it('turns a timed-out exec into AgentBrowserTimeoutError', async () => {
    const exec: ExecFn = async () => ({ stdout: '', exitCode: 1, timedOut: true });
    await expect(new AgentBrowserCli({ session: 's', exec }).run(['snapshot'])).rejects.toBeInstanceOf(AgentBrowserTimeoutError);
  });

  it('AgentBrowserCli kills a command past its timeout', async () => {
    // A real child: a script that sleeps far longer than the timeout. It must be killed, not waited for.
    const dir = mkdtempSync(join(tmpdir(), 'hoike-cli-'));
    try {
      const bin = join(dir, 'slow-agent-browser');
      writeFileSync(bin, '#!/bin/sh\nsleep 20\n');
      chmodSync(bin, 0o755);
      const started = Date.now();
      await expect(new AgentBrowserCli({ session: 's', binary: bin, timeoutMs: 300 }).run(['get', 'url'])).rejects.toThrow(/timed out after 300 ms/);
      expect(Date.now() - started).toBeLessThan(5_000);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('raw policy', () => {
  it('allows any command except the refused ones', () => {
    for (const args of [
      ['eval', 'document.title'], ['wait', '--fn', 'true'], ['get', 'styles', '#a'], ['is', 'visible', '#a'], ['find', 'label', 'x', 'click'], ['keyboard', 'type', 'abc'],
      ['mouse', 'move', '1', '2'], ['tab', 'list'], ['reload'], ['storage', 'local'], ['cookies', 'get'], ['network', 'route', 'https://x.test/a*', '--abort'], ['set', 'geo', '1', '2'],
      ['dblclick', '#a'], ['scrollintoview', '#a'], ['drag', '#a', '#b'], ['screenshot', '--annotate'], ['diff', 'snapshot'],
    ]) expect(() => assertRawAllowed(args), args.join(' ')).not.toThrow();
  });

  it('refuses chat, connect, close and file, server, other-session and profile commands and flags', () => {
    for (const args of [
      ['chat', 'hi'], ['connect', '9222'], ['close'], ['close', '--all'], ['dashboard', 'start'], ['stream', 'enable'], ['auth', 'list'], ['install'], ['upgrade'], ['batch', 'open x'],
      ['upload', '#f', '/etc/passwd'], ['download', '#a', '/tmp/x'], ['pdf', '/tmp/x.pdf'], ['record', 'start', '/tmp/x'], ['trace', 'start'], ['session', 'list'],
      ['screenshot', '/tmp/x.png'], ['cookies', 'set', '--curl', '/tmp/c'], ['open', 'https://x.test', '--profile', '/p'], ['get', 'url', '--model', 'm'], ['open', 'x', '--cdp', '9222'],
      ['open', 'x', '--state=/tmp/s.json'], ['open', 'x', '--session-name', 'n'], ['--cdp', '9222'], [],
    ]) expect(() => assertRawAllowed(args), args.join(' ')).toThrow(AgentBrowserRefusedError);
  });

  it('refuses everything that writes or reads a file on the pod: a HAR (every header and cookie), a diff baseline or output', () => {
    for (const args of [
      ['network', 'har', 'start'], ['network', 'har', 'stop'], ['network', 'har', 'stop', '/tmp/x.har'],
      ['diff', 'snapshot', '--baseline', '/proc/self/environ'], ['diff', 'screenshot', '--baseline', 'a.png', '-o', 'd.png'], ['diff', 'screenshot', '--baseline=a.png'], ['diff', 'url', 'https://a.test', 'https://b.test', '--output', '/tmp/x'],
    ]) expect(() => assertRawAllowed(args), args.join(' ')).toThrow(AgentBrowserRefusedError);
    // The reads that need no file stay open.
    for (const args of [['network', 'requests'], ['network', 'requests', '--filter', 'api'], ['network', 'request', 'r1'], ['diff', 'snapshot'], ['diff', 'screenshot']]) {
      expect(() => assertRawAllowed(args), args.join(' ')).not.toThrow();
    }
  });

  it('refuses what lifts the blocked routes or takes the browser away from the session: network unroute, quit, exit, inspect', () => {
    for (const args of [['network', 'unroute'], ['network', 'unroute', 'https://x.test/*'], ['quit'], ['exit'], ['inspect'], ['open', 'x', '--allowed-domains', '*']]) {
      expect(() => assertRawAllowed(args), args.join(' ')).toThrow(AgentBrowserRefusedError);
    }
    // Adding a route is still fine: it only blocks more.
    expect(() => assertRawAllowed(['network', 'route', 'https://x.test/a*', '--abort'])).not.toThrow();
  });

  it('refuses addinitscript: an init script outlives its step and would run inside the close-time teardown page', () => {
    expect(() => assertRawAllowed(['addinitscript', 'window.x = 1'])).toThrow(AgentBrowserRefusedError);
    expect(() => assertRawAllowed(['eval', 'window.x = 1'])).not.toThrow(); // a script that runs once is still under the escape hatch's rules
  });

  it('a raw-policy CLI applies it, and its typed sibling keeps the allowlist', async () => {
    const calls: string[][] = [];
    const exec: ExecFn = async (_c, args) => { calls.push(args); return { stdout: JSON.stringify({ success: true, data: {}, error: null }), exitCode: 0 }; };
    const raw = new AgentBrowserCli({ session: 's', exec, policy: 'raw' });
    await raw.run(['eval', 'document.title']);
    await raw.run(['find', 'label', 'Title', 'click']);
    await expect(raw.run(['chat', 'hi'])).rejects.toBeInstanceOf(AgentBrowserRefusedError);
    expect(calls).toHaveLength(2);
    await expect(new AgentBrowserCli({ session: 's', exec, allowEval: false }).run(['keyboard', 'type', 'x'])).rejects.toBeInstanceOf(AgentBrowserRefusedError);
  });
});

describe('saved sessions (PW1)', () => {
  it('the driver may save and load a state at a whole path, and nothing else of `state`; `raw` may not touch it at all', () => {
    expect(() => assertAllowedArgs(['state', 'save', '/home/u/.config/hoike-runner/sessions/.a.state'], { allowEval: false })).not.toThrow();
    expect(() => assertAllowedArgs(['state', 'load', '/home/u/.config/hoike-runner/sessions/.a.state'], { allowEval: false })).not.toThrow();
    for (const args of [['state', 'list'], ['state', 'clear', '--all'], ['state', 'save', 'relative.json'], ['state', 'load', '/a', '--extra'], ['state', 'show', '/a']]) {
      expect(() => assertAllowedArgs(args, { allowEval: false }), args.join(' ')).toThrow(AgentBrowserRefusedError);
    }
    expect(() => assertRawAllowed(['state', 'save', '/tmp/x.json'])).toThrow(AgentBrowserRefusedError);
  });
});
