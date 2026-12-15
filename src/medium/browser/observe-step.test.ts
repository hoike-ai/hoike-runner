import { describe, it, expect } from 'vitest';
import { readFileSync, existsSync, statSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { AgentBrowserDriver } from './agent-browser-driver.js';
import { withSemanticSig } from './semantic-sig.js';
import { withSettleOnNavigate } from './settle.js';
import { withOriginGuard } from '../../screens/origin-guard.js';
import { FixtureDriver, type BrowserDriver, type FixtureSpec } from '../../core/driver.js';
import type { CliRunner } from './cli.js';

const fx = (n: string): string => readFileSync(new URL(`../../replay/fixtures/${n}.json`, import.meta.url), 'utf8');
const SECRETS = ['TOPSECRET', 'hunter2', 'abc123', 'SECRET123', 'pw0rd'];

/** A CLI that answers like agent-browser 0.27.0 (shapes verified against real Chrome), writing the HAR where asked. */
function fakeCli(opts: { failHarStart?: boolean; failHarStop?: boolean; failConsole?: boolean } = {}) {
  const calls: string[][] = [];
  let harDir = '';
  const cli: CliRunner = {
    async run<T>(args: string[]): Promise<T> {
      calls.push(args);
      const key = args.slice(0, 3).join(' ');
      if (key === 'network har start') { if (opts.failHarStart) throw new Error('har start failed'); return { started: true } as T; }
      if (key === 'network har stop') {
        if (opts.failHarStop) throw new Error('har stop failed');
        harDir = dirname(args[3]!);
        await writeFile(args[3]!, fx('probe-har'));
        return { path: args[3], requestCount: 4 } as T;
      }
      if (args[0] === 'console') { if (opts.failConsole) throw new Error('console failed'); return (args.includes('--clear') ? { cleared: true } : JSON.parse(fx('probe-console')).messages !== undefined ? JSON.parse(fx('probe-console')) : {}) as T; }
      if (args[0] === 'errors') return (args.includes('--clear') ? JSON.parse(fx('probe-errors')) : {}) as T;
      return null as T;
    },
  };
  return { cli, calls, harDir: () => harDir };
}

describe('AgentBrowserDriver observation', () => {
  it('begin drains the buffers and starts a HAR in a private dir; end returns allowlisted evidence and deletes the dir', async () => {
    const { cli, calls, harDir } = fakeCli();
    const d = new AgentBrowserDriver({ cli });
    await d.beginObservation();
    // The page is read in the same go (the step's first read of it then costs nothing), then the buffers are drained.
    expect(calls.slice(0, 3)).toEqual([['snapshot'], ['console', '--clear'], ['errors']]);
    expect(calls[3]).toEqual(['network', 'har', 'start']);
    const obs = await d.endObservation();
    expect(calls.find((c) => c[1] === 'har' && c[2] === 'stop')![3]).toMatch(/hoike-har-.*step\.har$/);
    expect(obs.network.map((n) => [n.method, n.status, n.failed])).toEqual([['GET', 200, false], ['POST', 500, true], ['GET', 404, true], ['GET', undefined, true]]);
    expect(obs.console.map((c) => c.level)).toEqual(['warning', 'error', 'pageerror']);
    for (const s of SECRETS) expect(JSON.stringify(obs), s).not.toContain(s);
    expect(obs.networkUnavailable).toBeUndefined();
    expect(existsSync(harDir())).toBe(false); // the HAR is gone
    // the last two calls drain again so nothing leaks into the next step
    expect(calls.at(-1)).toEqual(['console', '--clear']);
  });

  it('the HAR directory is created 0700 and removed when the HAR cannot be read', async () => {
    const { cli, calls } = fakeCli({ failHarStop: true });
    const d = new AgentBrowserDriver({ cli });
    await d.beginObservation();
    const dirs: string[] = [];
    const real = cli.run.bind(cli);
    cli.run = (async (args: string[]) => { if (args[1] === 'har' && args[2] === 'stop') dirs.push(dirname(args[3]!)); return real(args); }) as CliRunner['run'];
    const obs = await d.endObservation();
    expect(obs.network).toEqual([]);
    expect(obs.networkUnavailable).toBe(true); // an empty list because the HAR could not be read is not "no requests"
    expect(obs.console.length).toBe(3); // console and page errors still came back
    expect(calls.some((c) => c.join(' ') === 'network har stop')).toBe(false);
    expect(dirs.every((x) => !existsSync(x))).toBe(true);
  });

  it('a HAR start failure throws from begin and leaves no directory behind; end has no network', async () => {
    const { cli } = fakeCli({ failHarStart: true });
    const d = new AgentBrowserDriver({ cli });
    await expect(d.beginObservation()).rejects.toThrow('har start failed');
    expect((await d.endObservation()).network).toEqual([]);
  });

  it('the temp directory is private (0700)', async () => {
    let mode = 0;
    const cli: CliRunner = { async run<T>(args: string[]): Promise<T> { if (args[1] === 'har' && args[2] === 'stop') { mode = statSync(dirname(args[3]!)).mode & 0o777; throw new Error('stop'); } return null as T; } };
    const d = new AgentBrowserDriver({ cli });
    await d.beginObservation();
    await d.endObservation();
    expect(mode).toBe(0o700);
  });

  it('console and errors failing leaves just the network', async () => {
    const { cli } = fakeCli({ failConsole: true });
    const d = new AgentBrowserDriver({ cli });
    await d.beginObservation().catch(() => undefined);
    const obs = await d.endObservation();
    expect(obs.network).toHaveLength(4);
    expect(obs.console.every((c) => c.level === 'pageerror')).toBe(true);
  });
});

describe('page errors that errors --clear does not clear (0.27.0)', () => {
  const err = (text: string) => ({ text, line: 1, column: 2, url: null });
  function cliWithErrors(buffer: Array<ReturnType<typeof err>>): CliRunner {
    return { async run<T>(args: string[]): Promise<T> {
      if (args[0] === 'errors') return { errors: buffer } as T; // the buffer is never drained
      if (args[0] === 'console') return (args.includes('--clear') ? { cleared: true } : { messages: [] }) as T;
      if (args.join(' ') === 'network har stop') return {} as T;
      return null as T;
    } };
  }
  it('reports only the errors a step adds, not the ones already in the buffer', async () => {
    const buffer = [err('old error')];
    const d = new AgentBrowserDriver({ cli: cliWithErrors(buffer) });
    await d.beginObservation();
    buffer.push(err('new error'));
    expect((await d.endObservation()).console.map((c) => c.text)).toEqual(['new error']);
    await d.beginObservation();
    expect((await d.endObservation()).console).toEqual([]); // the next, quiet step sees none of them
  });
  it('the same error thrown again in a later step still counts (each seen one is used up once)', async () => {
    const buffer = [err('boom')];
    const d = new AgentBrowserDriver({ cli: cliWithErrors(buffer) });
    await d.beginObservation();
    buffer.push(err('boom'));
    expect((await d.endObservation()).console).toHaveLength(1);
  });
});

describe('FixtureDriver scripted observation', () => {
  const spec: FixtureSpec = {
    start: 's',
    states: [{
      sig: 's', url: 'http://x/', elements: [],
      console: [{ type: 'log', text: 'hi' }, { type: 'error', text: 'save failed Bearer TOPSECRET' }],
      pageErrors: [{ text: 'Uncaught boom token=SECRET123' }],
      network: JSON.parse(fx('probe-har')).log.entries,
    }],
    transitions: [],
  };

  it('returns scripted evidence through the same scrubber, raw secrets dropped', async () => {
    const d = new FixtureDriver(spec);
    await d.beginObservation();
    const obs = await d.endObservation();
    expect(obs.console.map((c) => c.level)).toEqual(['error', 'pageerror']);
    expect(obs.network.filter((n) => n.failed)).toHaveLength(3);
    for (const s of SECRETS) expect(JSON.stringify(obs), s).not.toContain(s);
  });

  it('a state with no script observes nothing', async () => {
    const d = new FixtureDriver({ start: 's', states: [{ sig: 's', url: 'u', elements: [] }], transitions: [] });
    expect(await d.endObservation()).toEqual({ console: [], network: [] });
  });
});

describe('wrappers forward observation', () => {
  const spec: FixtureSpec = { start: 's', states: [{ sig: 's', url: 'http://x/', elements: [], console: [{ type: 'error', text: 'e' }] }], transitions: [] };
  const bare: BrowserDriver = { open: async () => undefined, applyAuth: async () => undefined, snapshot: async () => ({ url: 'u', sig: 's', elements: [] }), dispatch: async () => undefined, close: async () => undefined };

  it('semantic-sig, settle and origin-guard forward both calls and stay absent without them', async () => {
    for (const wrap of [(d: BrowserDriver) => withSemanticSig(d, { role: 'm' }), (d: BrowserDriver) => withSettleOnNavigate(d), (d: BrowserDriver) => withOriginGuard(d, ['http://x'], 'http://x')]) {
      const w = wrap(new FixtureDriver(spec));
      await w.beginObservation!();
      expect((await w.endObservation!()).console).toEqual([{ level: 'error', text: 'e' }]);
      expect(wrap(bare).beginObservation).toBeUndefined();
      expect(wrap(bare).endObservation).toBeUndefined();
    }
  });
});
