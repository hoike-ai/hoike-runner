import { EventEmitter } from 'node:events';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { RunnerUpdate } from '../contract/index.js';
import { configDirOf, placeOf, setAutoUpdate, writeKeyFile, writeProduct, type Place, type ProductRecord } from '../setup/files.js';
import type { Runner } from '../setup/process.js';
import { autoUpdateOf, manualUpdateOf, runUpdate, setupDirOf, startInPlace } from './run.js';
import type { UpdateOutcome } from './update.js';

// A temporary HOME for the files setup keeps; the runners, Hoʻike and the install are fakes.

let home: string;
beforeEach(() => { home = realpathSync(mkdtempSync(join(tmpdir(), 'update-run-'))); });
afterEach(() => { rmSync(home, { recursive: true, force: true }); });

// Made up at run time, so that no scanner takes it for a real key.
const KEY = `hoike_rnk_${'madeUp'}0123456789abcdef`;
const OFFER: RunnerUpdate = { package: `https://codeload.github.com/hoike-ai/hoike-runner/tar.gz/${'c'.repeat(40)}`, source: 'b'.repeat(40) };

function product(key: string, over: Partial<ProductRecord> = {}): Place {
  const place = placeOf(configDirOf({}, home), new URL('https://hoike.example.com'), key);
  writeKeyFile(place.keyFile, KEY);
  writeProduct(place, { hoike: 'https://hoike.example.com', product: key, productName: key.toUpperCase(), app: 'http://localhost:3000', folder: '/p', ...over });
  return place;
}

/** The one runner; `going` when it runs now. */
function fakeRunner(going: boolean, takesRequests = true) {
  let starts = 0;
  let restarts = 0;
  const runner: Runner = {
    logFile: '/l/runner.log',
    running: () => (going ? 42 : undefined),
    registered: () => going,
    start: async () => { starts++; return { ok: true, pid: 43 }; },
    stop: async () => true,
    restartWhenIdle: async () => { if (!going || !takesRequests) return false; restarts++; return true; },
  };
  return { runner, starts: () => starts, restarts: () => restarts };
}

describe('the auto-update setting', () => {
  it('is the computer’s, for every product: on unless the runner’s config says off, read again at each offer', () => {
    product('shop');
    const dir = configDirOf({}, home);
    expect(setupDirOf({}, home, true)).toBe(dir);
    const auto = autoUpdateOf({}, dir);
    expect(auto()).toBe(true);
    setAutoUpdate(dir, false);
    expect(auto()).toBe(false);
    // A runner from before one runner served every product finds the same setting through its key file.
    const old = placeOf(dir, new URL('https://hoike.example.com'), 'shop');
    expect(autoUpdateOf({}, setupDirOf({ HOIKE_RUNNER_KEY_FILE: old.keyFile }, home, false))()).toBe(false);
  });

  it('is on for a runner setup didn’t start, unless HOIKE_RUNNER_AUTO_UPDATE is off', () => {
    expect(setupDirOf({ HOIKE_RUNNER_KEY: KEY }, home, false)).toBeUndefined();
    expect(autoUpdateOf({ HOIKE_RUNNER_KEY: KEY }, undefined)()).toBe(true);
    expect(autoUpdateOf({ HOIKE_RUNNER_KEY: KEY, HOIKE_RUNNER_AUTO_UPDATE: 'off' }, undefined)()).toBe(false);
  });

  it('names the update command for the runner setup started, or the setup command for one it didn’t', () => {
    product('shop');
    expect(manualUpdateOf(configDirOf({}, home))).toBe('hoike-runner update');
    expect(manualUpdateOf(undefined)).toMatch(/on Runners/);
  });
});

describe('starting the new release in a terminal', () => {
  function child() {
    const calls: Array<{ command: string; args: readonly string[]; env: NodeJS.ProcessEnv | undefined; stdio: unknown }> = [];
    const kills: string[] = [];
    const proc = new EventEmitter() as EventEmitter & { kill: (s: string) => boolean };
    proc.kill = (s) => { kills.push(s); return true; };
    const spawn = ((command: string, args: readonly string[], options: { env?: NodeJS.ProcessEnv; stdio?: unknown }) => {
      calls.push({ command, args, env: options.env, stdio: options.stdio });
      return proc;
    }) as unknown as Parameters<typeof startInPlace>[0]['spawn'];
    return { calls, kills, proc, spawn };
  }

  it('runs it with the same arguments and environment, the key in the environment and never in the arguments', async () => {
    const c = child();
    const signals = new EventEmitter();
    const env = { HOIKE_RUNNER_KEY: KEY, PATH: '/usr/bin', HOME: home, HOIKE_SECRETS_FILE: '/s.json' };
    const argv = ['start', '--hoike', 'https://hoike.example.com', '--app', 'http://localhost:3000'];
    const done = startInPlace({
      argv, env, node: '/opt/node', log: () => undefined, spawn: c.spawn, signals: signals as unknown as NodeJS.Process,
      launch: { script: '/app/node_modules/@hoike/runner/bin/hoike-runner.mjs', env: { PATH: '/app/node_modules/.bin:/usr/bin' } },
    });
    expect(c.calls).toHaveLength(1);
    expect(c.calls[0]!.command).toBe('/opt/node');
    expect(c.calls[0]!.args).toEqual(['/app/node_modules/@hoike/runner/bin/hoike-runner.mjs', ...argv]);
    expect(c.calls[0]!.args.join(' ')).not.toContain('hoike_rnk_');
    expect(c.calls[0]!.env).toEqual({ ...env, PATH: '/app/node_modules/.bin:/usr/bin' });
    expect(c.calls[0]!.stdio).toBe('inherit');
    // Ctrl+C reaches it from the terminal; this one waits. SIGTERM, sent to this one alone, is passed on.
    signals.emit('SIGINT');
    expect(c.kills).toEqual([]);
    signals.emit('SIGTERM');
    expect(c.kills).toEqual(['SIGTERM']);
    c.proc.emit('exit', 0);
    expect(await done).toBe(0);
    // Once it is over, signals are this process's own again.
    signals.emit('SIGTERM');
    expect(c.kills).toEqual(['SIGTERM']);
  });

  it('refuses to put a key among the arguments', async () => {
    const c = child();
    const lines: string[] = [];
    const code = await startInPlace({ argv: ['start', `--key=${KEY}`], env: {}, node: 'node', log: (l) => lines.push(l), spawn: c.spawn, launch: { script: '/x', env: {} } });
    expect(code).toBe(1);
    expect(c.calls).toEqual([]);
    expect(lines.join('\n')).not.toContain(KEY);
  });
});

describe('hoike-runner update', () => {
  function run(argv: string[], over: { offer?: RunnerUpdate | undefined; outcome?: UpdateOutcome; going?: boolean; takesRequests?: boolean; held?: Array<{ product: string; jobId: string; kind: string }> } = {}) {
    const said: string[] = [];
    const asked: Array<{ product: string; key: string }> = [];
    const installed: RunnerUpdate[] = [];
    const stages: boolean[] = [];
    const pending: string[] = [];
    let switched = 0;
    const r = fakeRunner(over.going ?? false, over.takesRequests ?? true);
    const code = runUpdate({
      argv, env: {}, home, say: (l) => said.push(l), runner: r.runner, installed: (s) => pending.push(s), held: () => over.held ?? [], switchStaged: () => { switched++; },
      release: async (record, key) => { asked.push({ product: record.product, key }); return 'offer' in over ? over.offer : OFFER; },
      install: async (o, { stage }) => { installed.push(o); stages.push(stage); return over.outcome ?? { kind: 'installed', source: o.source, ...(stage ? { staged: true } : {}) }; },
    });
    return { code, said, asked, installed, stages, pending, starts: r.starts, restarts: r.restarts, switched: () => switched };
  }

  it('installs Hoʻike’s current release beside the copy a going runner uses, marks it not yet known to work, and has the runner start again as it between jobs', async () => {
    product('shop');
    product('blog');
    const t = run(['--product', 'shop'], { going: true, held: [{ product: 'blog', jobId: 'j7', kind: 'journey' }] });
    expect(await t.code).toBe(0);
    expect(t.asked).toEqual([{ product: 'shop', key: KEY }]);
    expect(t.installed).toEqual([OFFER]);
    expect(t.stages).toEqual([true]);
    expect(t.pending).toEqual([OFFER.source]);
    expect(t.starts()).toBe(0);
    expect(t.restarts()).toBe(1);
    expect(t.said.at(-1)).toBe('The runner starts again as it once the job it holds now is over (journey j7 for blog), and takes no new job meanwhile. To start it again now, cutting it off: hoike-runner update --now');
    expect(t.said.join('\n')).not.toContain(KEY);
  });

  it('--now: installs in place and starts the runner again at once, naming the jobs it cuts off', async () => {
    product('shop');
    const t = run(['--now'], { going: true, held: [{ product: 'shop', jobId: 'j1', kind: 'session' }] });
    expect(await t.code).toBe(0);
    expect(t.stages).toEqual([false]);
    expect(t.starts()).toBe(1);
    expect(t.said).toContain('Starting the runner again now cuts off session j1 for shop: it ends as failed, and can be run again.');
  });

  it('a runner from before it could be asked: the copy goes in place and it is started again', async () => {
    product('shop');
    const t = run([], { going: true, takesRequests: false });
    expect(await t.code).toBe(0);
    expect(t.switched()).toBe(1);
    expect(t.starts()).toBe(1);
  });

  it('with no runner going, installs in place and starts nothing that wasn’t registered', async () => {
    product('shop');
    const t = run([]);
    expect(await t.code).toBe(0);
    expect(t.stages).toEqual([false]);
    expect(t.starts()).toBe(0);
  });

  it('updates even when auto-update is off', async () => {
    product('shop');
    setAutoUpdate(configDirOf({}, home), false);
    const t = run([], { going: true });
    expect(await t.code).toBe(0);
    expect(t.installed).toEqual([OFFER]);
  });

  it('says so and changes nothing when the runner is up to date', async () => {
    product('shop');
    const t = run([], { offer: undefined });
    expect(await t.code).toBe(0);
    expect(t.installed).toEqual([]);
    expect(t.said.at(-1)).toMatch(/up to date/);
  });

  it('keeps what was installed and starts nothing when the update is refused', async () => {
    product('shop');
    const t = run([], { outcome: { kind: 'refused', why: 'commit is not the release' }, going: true });
    expect(await t.code).toBe(1);
    expect(t.starts()).toBe(0);
    expect(t.said.at(-1)).toContain('commit is not the release');
  });

  it('with another update under way, says to try again soon, not that it failed', async () => {
    product('shop');
    const t = run([], { outcome: { kind: 'busy', why: 'another update of this runner is under way (process 7)' }, going: true });
    expect(await t.code).toBe(1);
    expect(t.starts()).toBe(0);
    expect(t.said.at(-1)).toBe('Not updated now: another update of this runner is under way (process 7). Try again in a minute.');
  });

  it('says what to do on a computer setup never ran on, and for a wrong argument', async () => {
    const t = run([]);
    expect(await t.code).toBe(1);
    expect(t.said.at(-1)).toMatch(/setup command/);
    const u = run(['--everything']);
    expect(await u.code).toBe(2);
  });
});
