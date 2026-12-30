import { describe, it, expect } from 'vitest';
import { writeFile } from 'node:fs/promises';
import { AgentBrowserDriver } from './agent-browser-driver.js';
import { AgentBrowserRefusedError, AgentBrowserTimeoutError, type CliRunner } from './cli.js';
import { harClient, hideTypedText, scrubCommand, scrubConsoleInfo, withSecretPathSegments } from '../../replay/scrub.js';

// The raw step log is every agent-browser command, scrubbed as it is noted; the HAR names the browser.

const HAR = {
  log: {
    browser: { name: 'Chrome', version: '156.0.8078.149' }, creator: { name: 'agent-browser', version: '0.27.0' },
    entries: [{ startedDateTime: new Date().toISOString(), time: 5, request: { method: 'GET', url: 'https://staging.example.test/', headers: [{ name: 'Cookie', value: 'sid=NEVER' }, { name: 'user-agent', value: 'UA/iPhone' }] }, response: { status: 200, headers: [] } }],
  },
};

describe('scrubCommand', () => {
  it('keeps no script source, cookie, header, credential or storage value', () => {
    expect(scrubCommand(['eval', 'document.cookie'])).toEqual(['eval', '[script, 15 chars]']);
    expect(scrubCommand(['cookies', 'set', '__session', 's3cret', '--domain', 'x.test'])).toEqual(['cookies', 'set', '__session', '[hidden]']);
    expect(scrubCommand(['set', 'headers', '{"Authorization":"Bearer abc"}'])).toEqual(['set', 'headers', '[hidden]']);
    expect(scrubCommand(['set', 'credentials', 'ana', 'pw'])).toEqual(['set', 'credentials', '[hidden]']);
    expect(scrubCommand(['storage', 'local', 'set', 'k', 'v1'])).toEqual(['storage', 'local', 'set', 'k', '[hidden]']);
    expect(scrubCommand(['open', 'https://x.test/', '--headers', '{"a":"b"}'])).toEqual(['open', 'https://x.test/', '--headers', '[hidden]']);
  });

  it('redacts secrets in every other argument, and keeps the rest readable', () => {
    const open = ['open', 'https://x.test/m/abcdef?token=abc123'];
    // What follows a segment the environment names (the environment’s Settings tab) is a secret; without the setting an ordinary path stays readable.
    const named = withSecretPathSegments(['m'], () => scrubCommand(open));
    expect(named[1]).toContain('https://x.test/m/');
    expect(named[1]).not.toContain('abcdef');
    expect(named[1]).not.toContain('abc123');
    const plain = scrubCommand(open);
    expect(plain[1]).toContain('https://x.test/m/abcdef');
    expect(plain[1]).not.toContain('abc123');
    expect(scrubCommand(['click', '@e6'])).toEqual(['click', '@e6']);
    expect(scrubCommand(['fill', '@e1', 'password=hunter2'])[2]).toBe('password=[redacted]');
  });

  it('hides typed text in every form a command types it', () => {
    expect(hideTypedText(['fill', '@e1', 'pw'])).toEqual(['fill', '@e1', '[hidden]']);
    expect(hideTypedText(['type', '#code', '123456'])).toEqual(['type', '#code', '[hidden]']);
    expect(hideTypedText(['keyboard', 'inserttext', 'pw'])).toEqual(['keyboard', 'inserttext', '[hidden]']);
    expect(hideTypedText(['find', 'label', 'Code', 'fill', '123456'])).toEqual(['find', 'label', 'Code', 'fill', '[hidden]']);
    expect(hideTypedText(['press', 'x'])).toEqual(['press', '[hidden]']);
    expect(hideTypedText(['click', '@e1'])).toEqual(['click', '@e1']);
  });
});

describe('console info and log, and the browser behind a HAR', () => {
  it('reads only info and log, redacted', () => {
    expect(scrubConsoleInfo([{ type: 'info', text: 'ready' }, { type: 'error', text: 'boom' }, { type: 'log', text: 'x-api-key: abc' }, { type: 'debug', text: 'no' }]))
      .toEqual([{ level: 'info', text: 'ready' }, { level: 'log', text: 'x-api-key: [redacted]' }]);
  });

  it('takes the browser, agent-browser and User-Agent, and no other header', () => {
    expect(harClient(HAR)).toEqual({ browser: { name: 'Chrome', version: '156.0.8078.149' }, agentBrowser: '0.27.0', userAgent: 'UA/iPhone' });
    expect(harClient({ log: { entries: [] } })).toBeUndefined();
    expect(JSON.stringify(harClient(HAR))).not.toContain('NEVER');
  });
});

describe('the agent-browser driver\'s command log', () => {
  /** Answers like the CLI: writes the HAR where it is told to, times out a `click`, refuses a `download`. */
  const cli = (): CliRunner => {
    const run = async <T,>(args: string[]): Promise<T> => {
      if (args[0] === 'click') throw new AgentBrowserTimeoutError('click', 10);
      if (args[0] === 'download') throw new AgentBrowserRefusedError('no');
      if (args[0] === 'network' && args[2] === 'stop') await writeFile(args[3]!, JSON.stringify(HAR));
      if (args[0] === 'console' && args.length === 1) return { messages: [{ type: 'info', text: 'ready' }, { type: 'error', text: 'boom' }] } as T;
      if (args[0] === 'eval') return { result: [1280, 720, 2] } as T;
      return {} as T;
    };
    return { run, batch: async (commands) => commands.map((_, i) => (i === 1 ? { ok: false, error: 'x' } : { ok: true, data: null })) };
  };

  it('notes each command with its exit and time, and empties when read', async () => {
    const d = new AgentBrowserDriver({ cli: cli() });
    await d.dispatch({ kind: 'scroll', payload: 'down' });
    await expect(d.dispatch({ kind: 'click', target: { ref: '@e1' } })).rejects.toThrow();
    const log = d.takeCommandLog();
    expect(log.map((e) => [e.args[0], e.exit])).toEqual([['scroll', 0], ['click', -1]]);
    expect(log.every((e) => e.ms >= 0 && e.batch === undefined)).toBe(true);
    expect(d.takeCommandLog()).toEqual([]);
  });

  it('marks commands that shared one process, each with its own exit', async () => {
    const d = new AgentBrowserDriver({ cli: cli() });
    await d.beginObservation();
    const log = d.takeCommandLog();
    expect(log.map((e) => e.args[0])).toEqual(['snapshot', 'console', 'errors', 'network', 'get']); // the read asks for the address on its own
    expect(log.map((e) => [e.exit, e.batch])).toEqual([[0, 4], [1, 4], [0, 4], [0, 4], [0, undefined]]);
  });

  it('reports info lines, the browser and when the watch began beside the errors and the requests', async () => {
    const d = new AgentBrowserDriver({ cli: { run: cli().run } });
    await d.beginObservation();
    const seen = await d.endObservation();
    expect(seen.console).toEqual([{ level: 'error', text: 'boom' }]);
    expect(seen.info).toEqual([{ level: 'info', text: 'ready' }]);
    expect(seen.client).toEqual({ browser: { name: 'Chrome', version: '156.0.8078.149' }, agentBrowser: '0.27.0', userAgent: 'UA/iPhone' });
    expect(seen.startedMs).toBeGreaterThan(0);
  });

  it('reads the viewport the page reports', async () => {
    expect(await new AgentBrowserDriver({ cli: cli() }).viewport()).toEqual({ width: 1280, height: 720, deviceScaleFactor: 2 });
  });
});
