import type { ChildProcess, SpawnOptions } from 'node:child_process';
import { basename, dirname, join } from 'node:path';
import type { RunnerUpdate } from '../contract/index.js';
import { allProducts, autoUpdateOn, configDirOf, readKeyFile, type ProductRecord } from '../setup/files.js';
import type { Runner, Started } from '../setup/process.js';
import type { UpdateOutcome } from './update.js';

// The runner after an update, and `hoike-runner update`.

const OFF = new Set(['0', 'off', 'false', 'no']);

/**
 * The config folder of a runner started with this environment, when setup started it: the one runner reads every key from `<config>/hoike-runner/keys/`, and a runner from
 * before one runner served every product was given one of them in HOIKE_RUNNER_KEY_FILE. Undefined for a runner started otherwise.
 */
export function setupDirOf(env: NodeJS.ProcessEnv, home: string, configMode: boolean): string | undefined {
  if (configMode) return configDirOf(env, home);
  const keyFile = env['HOIKE_RUNNER_KEY_FILE']?.trim();
  if (keyFile === undefined || keyFile === '' || !keyFile.endsWith('.key') || basename(dirname(keyFile)) !== 'keys') return undefined;
  return dirname(dirname(keyFile));
}

/**
 * Whether a runner installs a new release by itself: yes, unless the runner's config says no (`setup --no-auto-update`), or HOIKE_RUNNER_AUTO_UPDATE is off. It is the
 * computer's setting, for every product. Read at each offer.
 */
export function autoUpdateOf(env: NodeJS.ProcessEnv, dir: string | undefined): () => boolean {
  const forced = env['HOIKE_RUNNER_AUTO_UPDATE']?.trim().toLowerCase();
  return () => {
    if (forced !== undefined && OFF.has(forced)) return false;
    return dir === undefined ? true : autoUpdateOn(dir);
  };
}

/** The line that updates this runner by hand: `hoike-runner update` for the one setup started; else the setup command again. */
export function manualUpdateOf(dir: string | undefined): string {
  if (dir !== undefined && allProducts(dir).length > 0) return 'hoike-runner update';
  return 'stop this runner, copy the command in Hoʻike (Settings, Runners) and run it again';
}

export interface InPlaceDeps {
  /** The runner's arguments after the program, as it was started: `start --hoike … --app …`. */
  argv: readonly string[];
  /** The environment it was started with, before anything was taken out of it: the key stays in the environment, never in the arguments. */
  env: NodeJS.ProcessEnv;
  node: string;
  /** What to run now: the installed copy, and the PATH with its agent-browser first. */
  launch: { script: string; env: NodeJS.ProcessEnv };
  spawn: (command: string, args: readonly string[], options: SpawnOptions) => Pick<ChildProcess, 'on' | 'kill'>;
  log: (line: string) => void;
  /** Where the signals this process gets are passed on from. Default: this process. */
  signals?: Pick<NodeJS.Process, 'on' | 'off'>;
}

/** Runs the newly installed runner in this one's place, in this terminal, with the same arguments and environment, and resolves to its exit code. */
export function startInPlace(deps: InPlaceDeps): Promise<number> {
  const args = [deps.launch.script, ...deps.argv];
  if (args.some((a) => a.includes('hoike_rnk_'))) {
    deps.log('Not starting the new runner: a runner key is among its arguments, where any program on this computer could read it.');
    return Promise.resolve(1);
  }
  const env = { ...deps.env, ...(deps.launch.env['PATH'] !== undefined ? { PATH: deps.launch.env['PATH'] } : {}) };
  const signals = deps.signals ?? process;
  return new Promise((resolve) => {
    const child = deps.spawn(deps.node, args, { env, stdio: 'inherit' });
    // Ctrl+C reaches the new runner from the terminal itself (one process group): passing it on too would be a second one, which ends it without its orderly stop. This one
    // only waits for it. SIGTERM, sent to this process alone, is passed on.
    const onInt = (): void => undefined;
    const onTerm = (): void => { child.kill('SIGTERM'); };
    signals.on('SIGINT', onInt);
    signals.on('SIGTERM', onTerm);
    const done = (code: number): void => { signals.off('SIGINT', onInt); signals.off('SIGTERM', onTerm); resolve(code); };
    child.on('error', (err: Error) => { deps.log(`The new runner couldn’t be started (${err.message}).`); done(1); });
    child.on('exit', (code: number | null) => done(code ?? 1));
  });
}

export interface UpdateCommandDeps {
  argv: readonly string[];
  env: NodeJS.ProcessEnv;
  home: string;
  say: (line: string) => void;
  runner: Runner;
  /** Asks that Hoʻike which release is current, with the key setup keeps for the product. Undefined: this one is. */
  release: (record: ProductRecord, key: string) => Promise<RunnerUpdate | undefined>;
  /**
   * Installs it, as a person asked for it (a release this computer skipped is tried again). `stage`: the runner is going, and its jobs run from the copy in place: the new one
   * waits beside it (`app.next`) until the runner is between jobs.
   */
  install: (offer: RunnerUpdate, how: { stage: boolean }) => Promise<UpdateOutcome>;
  /** Puts a copy waiting in `app.next` in place now, for a runner that is started again at once. */
  switchStaged?: () => void;
  /** The jobs the runner holds now (`start/requests.ts`), to say which a restart now cuts off. */
  held?: () => Array<{ product: string; jobId: string; kind: string }>;
  /** Moves a computer set up with one runner per product to the one runner (`migrate.ts`). */
  moveOld?: () => Promise<{ moved: boolean; started?: Started }>;
  /** Marks a release an update installed as not yet known to work (`installs.ts`). */
  installed?: (source: string) => void;
}

const USAGE = 'Usage: hoike-runner update [--product <product key>] [--now]';

/**
 * `hoike-runner update [--product <key>] [--now]`: the whole update in one step, for the runner setup installed. Asks Hoʻike (that product's first) which release is current,
 * installs it with the same checks an automatic update makes, and has the runner start again as it. Whether auto-update is on doesn't matter here. A runner that is going finishes
 * the jobs it holds first, and takes no new one meanwhile; with --now it starts again at once, and the jobs it holds are cut off (they are named first).
 */
export async function runUpdate(deps: UpdateCommandDeps): Promise<number> {
  const { say } = deps;
  let only: string | undefined;
  let now = false;
  for (let i = 0; i < deps.argv.length; i++) {
    const arg = deps.argv[i]!;
    if (arg === '--now') { now = true; continue; }
    const m = /^--product(?:=(.+))?$/.exec(arg);
    const value = m === null ? undefined : (m[1] ?? deps.argv[++i]);
    if (m === null || value === undefined || only !== undefined) { say(USAGE); return 2; }
    only = value;
  }
  const dir = configDirOf(deps.env, deps.home);
  // A computer still set up with one runner per product is moved to the one runner first: then there is one runner to update.
  const moved = await deps.moveOld?.();
  if (moved?.started?.ok === false) return 1;
  const all = allProducts(dir).filter((p) => p.record.app !== undefined);
  const named = all.filter((p) => only === undefined || p.record.product === only);
  if (named.length === 0) {
    say(only === undefined ? 'No runner was set up on this computer. Run the setup command Hoʻike gives you.' : `No runner was set up on this computer for ${only}. Run the setup command Hoʻike gives you.`);
    return 1;
  }
  // The product named first; then the others, so that the release is the newest any of them offers.
  const chosen = [...named, ...all.filter((p) => !named.includes(p))];
  let offer: RunnerUpdate | undefined;
  let asked = 0;
  for (const { place, record } of chosen) {
    const key = readKeyFile(place.keyFile);
    if (!key.ok) { say(`${record.productName}: ${key.missing ? 'this computer has no runner key for it' : key.problem} Run setup again for it.`); continue; }
    try {
      const got = await deps.release(record, key.key);
      asked++;
      if (got !== undefined) { offer = got; break; }
    } catch (err) {
      say(`Couldn’t ask ${record.hoike} which runner is current (${err instanceof Error ? err.message : 'error'}).`);
    }
  }
  if (offer === undefined) {
    if (asked === 0) return 1;
    say('This runner is up to date: it is the release Hoʻike runs now.');
    return 0;
  }
  say(`Updating to ${offer.source}…`);
  const { runner } = deps;
  const going = runner.running() !== undefined;
  const out = await deps.install(offer, { stage: going && !now });
  if (out.kind !== 'installed') {
    if (out.kind === 'busy') { say(`Not updated now: ${out.why}. Try again in a minute.`); return 1; }
    if (out.kind === 'limited') {
      say(`Not updated now: ${out.why}. ${out.until !== undefined ? `Try again after ${new Date(out.until).toTimeString().slice(0, 5)}.` : 'Try again in an hour.'}`);
      return 1;
    }
    say(out.kind === 'unreachable' ? `Not updated: ${out.why}. Try again in a while.` : `Not updated: ${out.why}. The runner installed before is kept.`);
    return 1;
  }
  say(`Installed the runner release ${out.source}.`);
  deps.installed?.(out.source);
  // The runner runs the installed copy: started again, it runs the new code, for every product. One that is going does so between jobs.
  if (out.staged === true) {
    if ((await runner.restartWhenIdle?.()) === true) {
      const held = deps.held?.() ?? [];
      say(held.length === 0
        ? 'The runner starts again as it in a moment.'
        : `The runner starts again as it once the job${held.length === 1 ? '' : 's'} it holds now ${held.length === 1 ? 'is' : 'are'} over (${held.map(jobWords).join(', ')}), and takes no new job meanwhile. To start it again now, cutting ${held.length === 1 ? 'it' : 'them'} off: hoike-runner update --now`);
      return 0;
    }
    // A runner from before it could be asked: started again now.
    deps.switchStaged?.();
  }
  if (runner.running() === undefined && runner.registered?.() !== true) return 0;
  if (going) {
    const held = deps.held?.() ?? [];
    if (held.length > 0) say(`Starting the runner again now cuts off ${held.map(jobWords).join(', ')}: ${held.length === 1 ? 'it ends' : 'they end'} as failed, and can be run again.`);
  }
  const started = await runner.start();
  if (started.ok) { say(`Started the runner again (process ${String(started.pid)}).`); return 0; }
  say(`The runner didn’t start again. It said: ${started.said === '' ? '(nothing)' : started.said}. Its log: ${runner.logFile}`);
  return 1;
}

const jobWords = (j: { product: string; jobId: string; kind: string }): string => `${j.kind} ${j.jobId} for ${j.product}`;
