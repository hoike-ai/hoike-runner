#!/usr/bin/env node
import { execFileSync, spawn } from 'node:child_process';
import { readFileSync, realpathSync } from 'node:fs';
import { platform, arch, homedir, hostname } from 'node:os';
import { basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import { harmless, printableJson } from '../core/printable.js';
import { RunnerClient, KeyRefused } from '../serve/client.js';
import { ConfigError, readServeConfig } from '../serve/config.js';
import { makeExecutor } from '../serve/execute.js';
import { DEFAULT_RUNNER_SETTINGS } from '../contract/safety.js';
import { loadSettings, settingsPathOf } from '../local/settings.js';
import { hostPortsOf, inContainer, startHostForwarder, type HostAccess } from '../net/host-forwarder.js';
import { askHidden, askShown, dropRetiredSessions, runSecretsCommand, warnMissingSecrets } from '../secrets/command.js';
import { ownBrowsers } from '../medium/browser/own-browsers.js';
import { madeAccountsOf, settleAccounts } from '../secrets/made-accounts.js';
import { savedSessionsOf } from '../secrets/saved-sessions.js';
import { liveSecrets } from '../secrets/live.js';
import type { SecretStore } from '../secrets/store.js';
import { serve } from '../serve/serve.js';
import { appAnswers, findChrome, thisMachine } from '../start/preflight.js';
import { ACCOUNT_EVERY_MS, startRunner, UPDATED, type Served } from '../start/start.js';
import { describeError } from '../serve/describe-error.js';
import { logBehind } from '../serve/stopped-log.js';
import { takeAccount } from '../setup/account.js';
import { appDirOf, installApp, installedParts, launchOf, stagedCopy, switchToStaged } from '../setup/app.js';
import { claudeCode } from '../setup/claude.js';
import { allProducts, configDirOf, foldOldProductsWaiting, noteClaim, readKeyFile, runnerLogOf } from '../setup/files.js';
import { capLog } from '../setup/log-cap.js';
import { storedNodes } from '../setup/stored-node.js';
import type { AccountProduct, RunnerUpdate, SignInNeed } from '../contract/index.js';
import { endOf, markPending, markWorking, skippedWhy, startOf, stopAsked, unskip } from '../update/installs.js';
import { CONFIG_WAIT_MS, LockBusy, lockFileOf, takeLock, unlock, waitForLock, withLockSync } from '../update/lock.js';
import { heldJobs, take, writeJobs, type HeldJob } from '../start/requests.js';
import { buildLabel } from '../update/build.js';
import { numberOf, releaseOf } from '../update/release.js';
import { autoUpdateOf, manualUpdateOf, runUpdate, setupDirOf, startInPlace } from '../update/run.js';
import { installedReleaseOf, installedSourceOf, installUpdate, npmStage, refusedOffer, type UpdateOutcome } from '../update/update.js';
import { moveToOneRunner, oldRunnersOf } from '../setup/migrate.js';
import { runnerProcess, stopFrom, type Started } from '../setup/process.js';
import { FULL_SPEED_AFTER_MS, ONE, launchdServices, runCommand, SERVICE_MARK, serviceExitOf, serviceRunner, systemdServices, toFullSpeed, type Exec } from '../setup/service.js';
import { runSetup, runStatus, runStop, servedOf, SETUP_USAGE } from '../setup/setup.js';
import { runUninstall } from '../setup/uninstall.js';

// hoike-runner setup   on your own computer, in your project: signs in through the browser, keeps the key, adds Hoʻike and its skill to Claude Code, starts the runner in the
//                      background, and shows that it works: the runner opens the app, and a visitor's journey runs. With no terminal, the outcome is one line of JSON on standard output
// hoike-runner stop [--product <key>] | status   the runner setup started: one per computer, serving every product set up on it
// hoike-runner start   with no arguments and no key: the one runner, serving every product in its config (what setup's service runs)
// hoike-runner uninstall [--everything] [--keep-secrets] [--yes]   takes off this computer what setup put on it
// hoike-runner start   on your own computer, next to your app: checks Chrome, agent-browser and the app, then serves
//                      --watch: also a view-only page on this computer that shows the runs as they go (`local/watch.ts`)
// hoike-runner secrets set --role <role> --product <key> | set <name> | confirm --role <role> --product <key> | unset <name> | list | clear-sessions   a test password typed at a prompt that
//                                          doesn't show it, after a y to the sites it may be typed on, kept in the computer's secure store (Keychain, Credential Manager, Secret Service) or
//                                          else <config>/hoike-runner/secrets.json (mode 600); confirm shows a role's new sites and asks; list says names, holders and sites only
// hoike-runner secrets set --product <key> --from-file <path>   every role's test values from a file of KEY=value lines, for Local and Test environments; prints none of them
// hoike-runner serve   long-polls Hoʻike for jobs and runs them (the hosted runner's container and a customer's)
// hoike-runner run --product <key> --environment <name> [--wait]   in a pipeline: asks Hoʻike for a run and exits with its verdict
// hoike-runner mcp     Claude's tools on this machine, over stdio, with files in .hoike/ and no Hoʻike account
// In a container, an app on the computer around it is opened as http://localhost:<port>: list the ports in HOIKE_HOST_PORTS (default 3000).
// Test passwords are read by name from HOIKE_SECRETS_FILE (a mounted file) or HOIKE_SECRET_<NAME>; only their names are ever said.
// A key is read from HOIKE_RUNNER_KEY_FILE (a mounted file) or HOIKE_RUNNER_KEY, and is never printed.

// The bundle a customer installs has its version written in (`scripts/bundle.mjs`); from source it is read from package.json.
declare const HOIKE_RUNNER_VERSION: string | undefined;
const VERSION = ((): string => {
  if (typeof HOIKE_RUNNER_VERSION === 'string') return HOIKE_RUNNER_VERSION;
  try {
    return (JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as { version?: string }).version ?? '0.0.0';
  } catch {
    return '0.0.0';
  }
})();

const log = (line: string): void => { process.stderr.write(`${new Date().toISOString()} ${harmless(line)}\n`); };

/** This program, and the source commit its release was exported from (none when run from source). */
const SCRIPT = fileURLToPath(import.meta.url);
const SOURCE = releaseOf(SCRIPT).source;
const RELEASE = numberOf(releaseOf(SCRIPT));
/** The version as a person is shown it; Hoʻike is told `VERSION`. */
const BUILD = buildLabel(VERSION, releaseOf(SCRIPT));

async function main(argv: string[]): Promise<number> {
  const [command] = argv;
  // What a new copy is asked before it is put in place (`setup/app.ts`): answering at all says it loads.
  if (command === '--version') { process.stdout.write(`hoike-runner ${BUILD}\n`); return 0; }
  if (command === 'setup' && (argv.includes('--help') || argv.includes('-h'))) { process.stdout.write(`${SETUP_USAGE}\n`); return 0; }
  if (command === 'setup' || command === 'stop' || command === 'status' || command === 'uninstall' || command === 'update') return runSetupCommand(command, argv.slice(1));
  if (command === 'start') return runStart(argv.slice(1));
  if (command === 'unlock') return runUnlock();
  if (command === 'secrets') return runSecrets(argv.slice(1));
  if (command === 'serve') {
    // Hoʻike's own runner starts this way: it never opens a page.
    if (argv.includes('--watch')) { log('--watch is for hoike-runner start, on your own computer.'); return 78; }
    return runServe();
  }
  if (command === 'run') return (await import('../ci/run.js')).runPipeline(argv.slice(1), { env: process.env, say: (line) => { process.stderr.write(`${harmless(line)}\n`); } });
  // Only this command needs the MCP server's library: it is read when it is used.
  if (command === 'mcp') return (await import('../local/run.js')).runMcp(argv.slice(1), VERSION, log, BUILD);
  // Asked for, the usage is the answer; otherwise it says what was wrong.
  const asked = command === undefined || command === '--help' || command === '-h';
  (asked ? process.stdout : process.stderr).write('usage: hoike-runner setup [--hoike <address>] [--product <key>] [--agent-only | --runner-only] [--no-auto-update | --auto-update] | stop [--product <key>] | status | update [--product <key>] | unlock | uninstall [--everything] [--keep-secrets] [--yes] | uninstall --product <key> [--yes] | start [--hoike <address> --app <address>] [--watch] | secrets set --role <role> --product <key> | secrets set --product <key> --from-file <path> | secrets confirm --role <role> --product <key> | secrets unset <name> | secrets list | secrets clear-sessions | serve | mcp [--dir <folder>] | run --product <key> --environment <name> [--wait] [--help]\n'
    + '\n  setup                    connects this folder, adds the product to this computer’s one runner, which serves every product set up here, and shows that it works.\n'
    + '  setup --no-auto-update   the runner doesn’t install Hoʻike’s new releases by itself; it says when one is available. --auto-update turns it on again.\n'
    + '  stop --product <key>     the runner stops serving that product and goes on for the others. Without --product it stops.\n'
    + '  update                   installs Hoʻike’s current runner release now and starts the runner again.\n'
    + '  unlock                   removes the lock an update left behind, when no update of the runner is running on this computer.\n'
    + '  uninstall --product      takes that product off the runner and revokes its key; the runner goes on for the others.\n'
    + '  uninstall                removes the runner from this computer (services, keys, settings, saved sessions, secrets), to move it elsewhere.\n'
    + '                           Hoʻike keeps your product and results. Claude Code is left as it is.\n'
    + '  uninstall --everything   also removes Claude Code’s hoike entry for this folder, revokes its token and deletes ./.hoike/, to start over.\n');
  return asked ? 0 : 2;
}

/** npm, given longer than the other commands: it copies the runner into its own folder. */
const npmCommand: Exec = (command, args, how) => {
  try {
    return { code: 0, out: execFileSync(command, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 300_000, ...how }) };
  } catch (err) {
    const e = err as { status?: number | null; stderr?: string; message: string };
    return { code: e.status ?? 1, out: e.stderr?.trim() || e.message };
  }
};

/**
 * Installs an offered release as setup installs the runner, after the checks in update/release.ts: with this computer's update lock held, never a release numbered lower than
 * the one running or installed, and never one this computer skips unless a person asked for it (`manual`). `stage`: into `app.next`, for a runner that is going to put in
 * place between jobs. `env` is the environment the runner was started with.
 */
const installer = (env: NodeJS.ProcessEnv, home: string, how: { manual?: boolean; stage?: boolean } = {}) => {
  const dir = configDirOf(env, home);
  return async (offer: RunnerUpdate): Promise<UpdateOutcome> => {
    const out = await installUpdate(offer, {
      fetch,
      stage: npmStage({ env, home, exec: npmCommand }),
      install: (script, agentBrowser, again) => installApp({
        home, env, script, node: process.execPath, exec: npmCommand, agentBrowser, ...(how.stage === true ? { stage: true } : {}), ...(again?.again === true ? { again: true } : {}),
      }),
      installedSource: installedSourceOf(env, home),
      floor: () => Math.max(RELEASE, numberOf(installedReleaseOf(env, home)())),
      lock: () => takeLock(dir),
      skipped: (source) => skippedWhy(dir, source),
      unskip: (source) => { unskip(dir, source); },
    }, { manual: how.manual === true });
    // Not known to work until it has asked for work: one that crashes twice before that is switched back (installs.ts).
    if (out.kind === 'installed' && (out.source !== SOURCE || out.again === true)) markPending(dir, out.source);
    return out;
  };
};

/** Puts the copy waiting in `app.next` in place, holding the computer's lock: for a command a person runs. */
const switchStaged = (env: NodeJS.ProcessEnv, home: string): boolean => withLockSync(configDirOf(env, home), () => switchToStaged(env, home));

/**
 * The same, for the runner: the lock is waited for without stopping anything else it does (its claims, its requests, a SIGTERM), at most `ms`. Throws `LockBusy` when it stays
 * held, or the runner is stopping.
 */
async function switchStagedWaiting(env: NodeJS.ProcessEnv, home: string, ms: number, signal: AbortSignal): Promise<boolean> {
  const lock = await waitForLock(configDirOf(env, home), ms, pause, {}, signal);
  if (!lock.ok) throw new LockBusy(lock.holder);
  try { return switchToStaged(env, home); } finally { lock.release(); }
}

/** Whether `pid` is a hoike-runner process: one that may hold the lock for an update. */
const isRunnerProcess = (pid: number): boolean => {
  try {
    return /hoike-runner/.test(execFileSync('ps', ['-o', 'command=', '-p', String(pid)], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }));
  } catch {
    return false;
  }
};

/** `hoike-runner unlock`: removes the update lock when no runner process holds it. */
function runUnlock(): number {
  const say = (line: string): void => { process.stderr.write(`${harmless(line)}\n`); };
  const dir = configDirOf(process.env, homedir());
  const done = unlock(dir, { isRunner: isRunnerProcess });
  if (done.kind === 'none') { say('There is no update lock on this computer: nothing to do.'); return 0; }
  if (done.kind === 'held') {
    say(`An update of the runner is under way (process ${String(done.holder)}), and holds the lock: it is left. If it seems stuck, stop that process first, then run this again.`);
    return 1;
  }
  say(`Removed the update lock ${lockFileOf(dir)}${done.holder > 0 ? `, left by process ${String(done.holder)}, which no longer runs an update` : ''}. Updates and setup can go on now.`);
  return 0;
}

const real = (path: string): string => { try { return realpathSync(path); } catch { return path; } };
const pause = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** This computer's kind of per-user service, when it has one. */
function managerOf(env: NodeJS.ProcessEnv, home: string) {
  const managerDeps = { home, env, exec: runCommand, sleep: pause };
  return process.platform === 'darwin' ? launchdServices({ ...managerDeps, uid: process.getuid!() })
    : process.platform === 'linux' ? systemdServices(managerDeps)
      : undefined;
}

/** This computer's one runner, as setup starts it. */
function oneRunner(env: NodeJS.ProcessEnv, home: string, say: (line: string) => void) {
  const dir = configDirOf(env, home);
  const manager = managerOf(env, home);
  const launch = (): { script: string; env: NodeJS.ProcessEnv } => launchOf({ env, home, script: SCRIPT });
  const detached = runnerProcess({ script: SCRIPT, env, cwd: dir, dir, launch });
  const runner = serviceRunner({ manager, detached, script: SCRIPT, node: process.execPath, env, cwd: dir, dir, say, sleep: pause, launch });
  /** Moves a computer set up with one runner per product to this one, with the update lock held. `last`: the old service doing it. */
  const moveOld = async (last?: string): Promise<{ moved: boolean; started?: Started }> => {
    if (!oldRunnersOf({ dir, manager })) return { moved: false };
    const lock = await waitForLock(dir, 3 * 60_000, pause);
    if (!lock.ok) { say('The runners from before one runner served every product are left for now: another update of this runner is under way. Run this again in a minute.'); return { moved: false }; }
    try {
      return await moveToOneRunner({ dir, manager, start: () => runner.start(), stop: stopFrom, say, ...(last !== undefined ? { last } : {}) });
    } finally {
      lock.release();
    }
  };
  return { dir, manager, detached, runner, moveOld };
}

async function runSetupCommand(command: 'setup' | 'stop' | 'status' | 'uninstall' | 'update', argv: string[]): Promise<number> {
  const say = (line: string): void => { process.stderr.write(`${harmless(line)}\n`); };
  try {
    return await setupCommand(command, argv, say);
  } catch (err) {
    // A change of runner.json or of the installed copy waits for the computer's lock; held for too long by another, nothing was changed.
    if (err instanceof LockBusy) { say(err.message); return 1; }
    throw err;
  }
}

async function setupCommand(command: 'setup' | 'stop' | 'status' | 'uninstall' | 'update', argv: string[], say: (line: string) => void): Promise<number> {
  const env = process.env;
  const home = homedir();
  const { dir, manager, runner, moveOld } = oneRunner(env, home, say);
  if (command === 'uninstall') {
    return runUninstall({
      argv, env, cwd: process.cwd(), home, say, fetch, services: manager, runner, claude: claudeCode(env, home), version: VERSION,
      interactive: process.stdin.isTTY === true, confirm: (prompt) => askShown(prompt),
    });
  }
  if (command === 'stop') return runStop({ argv, env, home, say, runner });
  if (command === 'status') {
    const nodes = (): string[] => storedNodes([...installedParts(env, home).commands, ...(manager?.installed() ?? []).map((s) => s.file)]);
    return runStatus({ argv, env, home, say, runner, build: BUILD, storedNodes: nodes });
  }
  if (command === 'update') {
    return runUpdate({
      argv, env, home, say, runner, moveOld: () => moveOld(),
      install: (offer, { stage }) => installer(env, home, { manual: true, stage })(offer),
      switchStaged: () => { switchStaged(env, home); },
      held: () => heldJobs(dir),
      release: async (record, key) => (await new RunnerClient({ baseUrl: record.hoike, key }).release({
        version: VERSION, ...(SOURCE !== undefined ? { source: SOURCE, ...(RELEASE > 0 ? { release: RELEASE } : {}) } : {}),
      })).update,
    });
  }
  return runSetup({
    argv, env, cwd: process.cwd(), home, hostname: hostname(), say, fetch, runner, moveOld: () => moveOld(), claude: claudeCode(env, home),
    sleep: pause, now: () => Date.now(),
    out: (line) => { process.stdout.write(`${printableJson(line)}\n`); }, ask: process.stdin.isTTY === true ? (prompt) => askShown(prompt) : undefined,
    browser: () => findChrome(thisMachine(env)), appAnswers: (app) => appAnswers(app),
    // Holding the computer's lock: an update, or another setup, may be installing a copy too.
    install: ({ stage }) => withLockSync(dir, () => installApp({ home, env, script: SCRIPT, node: process.execPath, exec: npmCommand, stage })),
    switchStaged: () => { switchStaged(env, home); },
    openBrowser: (url) => {
      const opener = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? undefined : 'xdg-open';
      if (opener === undefined) return;
      try {
        const child = spawn(opener, [url], { detached: true, stdio: 'ignore' });
        child.on('error', () => undefined);
        child.unref();
      } catch { /* the address is printed too */ }
    },
  });
}

async function runSecrets(argv: string[]): Promise<number> {
  const env = process.env;
  const say = (line: string): void => { process.stderr.write(`${harmless(line)}\n`); };
  // What the roles need is asked of each Hoʻike that setup signed this computer in to, with the key it keeps.
  const set = allProducts(configDirOf(env, homedir()));
  const askedOf = async ({ place, record }: (typeof set)[number]): Promise<SignInNeed[]> => {
    const key = readKeyFile(place.keyFile);
    if (!key.ok) throw new Error('this computer has no key for the product');
    return new RunnerClient({ baseUrl: record.hoike, key: key.key }).signInNames();
  };
  const needs = async (product?: string): Promise<SignInNeed[]> =>
    (await Promise.all(set.filter((p) => product === undefined || p.record.product === product).map((p) => (product === undefined ? askedOf(p).catch((): SignInNeed[] => []) : askedOf(p))))).flat();
  // The products it was set up for, each with its app's address: a secret set now is for those.
  const products = (): Array<{ key: string; id?: string; app?: string }> => set.map(({ record }) => ({ key: record.product, ...(record.productId !== undefined ? { id: record.productId } : {}), ...(record.app !== undefined ? { app: record.app } : {}) }));
  return runSecretsCommand(argv, { env: { HOME: homedir(), ...env }, say, interactive: process.stdin.isTTY === true, ask: (prompt) => askHidden(prompt), confirm: (prompt) => askShown(prompt), needs, products });
}

/** A release that has run this long without stopping works, whether or not its app has let it ask for work yet. */
const WORKS_AFTER_MS = 10 * 60_000;

async function runStart(argv: string[]): Promise<number> {
  // Plain lines, no timestamps: a person is reading them as they appear.
  const say = (line: string): void => { process.stderr.write(`${harmless(line)}\n`); };
  // Read before the start takes things out of the environment. `started` is the environment as it was, key and all: it is given only to the new release after an update, in its
  // environment, the way this one got it.
  const asService = process.env[SERVICE_MARK] !== undefined;
  const started = { ...process.env };
  const home = homedir();
  // No arguments and no key given: the one runner, serving every product in its config.
  const configMode = argv.every((a) => a === '--watch') && (started['HOIKE_RUNNER_KEY'] ?? '').trim() === '' && (started['HOIKE_RUNNER_KEY_FILE'] ?? '').trim() === '';
  const dir = setupDirOf(started, home, configMode);
  const one = oneRunner(started, home, say);
  // The one runner's output goes to its log, which only grows: cut down here, at each start.
  if (configMode || asService) capLog(runnerLogOf(one.dir));
  const abort = new AbortController();
  const stop = (): void => {
    if (abort.signal.aborted) return;
    // Asked to stop: it winds down as asked, and being killed before its jobs are over is no crash of this release.
    if (dir !== undefined) try { stopAsked(dir, SOURCE); } catch { /* only for going back after a bad update */ }
    abort.abort();
  };
  for (const sig of ['SIGTERM', 'SIGINT'] as const) process.once(sig, stop);

  // A runner from before one runner served every product, started by its own service: it moves this computer to the one runner, which serves its product too. Taking its own
  // service away ends this process. When the one runner doesn't start, it goes on as it was.
  const keyFile = started['HOIKE_RUNNER_KEY_FILE']?.trim();
  if (!configMode && asService && dir !== undefined && keyFile !== undefined) {
    const moved = await one.moveOld(basename(keyFile, '.key'));
    if (moved.started?.ok === true) return 0;
  }

  const app = appDirOf(started, home);
  const again = (): Promise<number> | number => (asService ? UPDATED
    : startInPlace({ argv: ['start', ...argv], env: started, node: process.execPath, launch: launchOf({ env: started, home, script: SCRIPT }), log: say, spawn: (c, a, o) => spawn(c, a, o) }));
  // A new copy the start couldn't put in place (the lock stayed held): the runner serves meanwhile, and tries again as it does after a restart asked for.
  let switchLater = false;
  if (configMode && stagedCopy(started, home)) {
    // A new copy was left waiting for this runner to be between jobs, and it stopped first: it goes in place now, and starts.
    let switched = false;
    try {
      switched = await switchStagedWaiting(started, home, 60_000, abort.signal);
    } catch (err) {
      if (!(err instanceof LockBusy)) throw err;
      if (!abort.signal.aborted) { say(`The copy of the runner installed while it was going can’t be put in place yet: ${err.message}`); switchLater = true; }
    }
    if (abort.signal.aborted) return 0;
    if (switched) { say('Starting as the copy of the runner installed while it was going.'); return again(); }
  }
  if (dir !== undefined) {
    // A release an update installed that crashed twice before it ever asked for work: the copy before it goes back, and starts in its place.
    const back = startOf(dir, app, SOURCE);
    if (back.kind === 'rolledBack') {
      say(`The runner release ${back.source} crashed twice before it asked Hoʻike for work, so this computer went back to the release it had before. It won’t install ${back.source} again by itself; a newer release will be installed when Hoʻike offers one, and hoike-runner update installs this one again.`);
      return again();
    }
    if (back.kind === 'stuck') say(`The runner release ${back.source} crashed twice before it asked Hoʻike for work, and there is no release before it on this computer to go back to. Its log says why. To install Hoʻike’s current release again: hoike-runner update`);
  }
  // Known to work once it has asked for work, or run for a while.
  let works = false;
  const working = (): void => { if (!works && dir !== undefined) { works = true; markWorking(dir, SOURCE); } };
  const worksTimer = setTimeout(working, WORKS_AFTER_MS);
  worksTimer.unref();

  let products: Served[] | undefined;
  const fromConfig = (): Served[] => servedOf(one.dir).map(({ place, record }) => ({
    name: record.product, ...(record.productId !== undefined ? { productId: record.productId } : {}), hoike: record.hoike, app: record.app!, keyFile: place.keyFile, place: place.name,
  }));
  if (configMode) {
    // The config, with anything from before one runner served every product folded into it. The services from then are taken away by setup or the update, under the lock.
    // Waited for without blocking: a SIGTERM meanwhile stops it.
    try { await foldOldProductsWaiting(one.dir, CONFIG_WAIT_MS, pause, abort.signal); } catch (err) { if (!(err instanceof LockBusy)) throw err; }
    if (abort.signal.aborted) return 0;
    products = fromConfig();
  }
  // When each product last got an answer to a claim, for `hoike-runner status`: written at most once a minute each.
  const lastNoted = new Map<string, number>();
  const claimed = (p: Served | undefined): void => {
    working();
    if (p?.place === undefined) return;
    const at = Date.now();
    if (at - (lastNoted.get(p.place) ?? 0) < 60_000) return;
    lastNoted.set(p.place, at);
    try { noteClaim(one.dir, p.place, new Date(at)); } catch { /* only for status */ }
  };

  // Only a release updates itself: run from source, it is not one.
  const installs = dir ?? configDirOf(started, home);
  const updates = SOURCE === undefined ? undefined : {
    auto: autoUpdateOf(started, dir), manual: manualUpdateOf(dir), install: installer(started, home),
    // A release this computer skips, or one Hoʻike says is older than this one, is refused before any product's jobs are let finish for it.
    refuses: (offer: RunnerUpdate) => refusedOffer(offer, {
      skipped: (source) => skippedWhy(installs, source), floor: () => Math.max(RELEASE, numberOf(installedReleaseOf(started, home)())),
    }),
  };
  // Not before here: a runner that only starts another in its place has no browsers, and the signals are that one's.
  const browsers = await ownBrowsers({ env: process.env, stop, log: configMode ? log : say });
  const code = await startRunner({
    argv, env: process.env, version: VERSION, build: BUILD, nodeVersion: process.versions.node, log: configMode ? log : say, announce: say, ...(configMode ? { logFile: logBehind(runnerLogOf(one.dir)) } : {}), signal: abort.signal, claimed,
    ...(products !== undefined ? { products } : {}),
    ...(SOURCE !== undefined ? { source: SOURCE, release: RELEASE } : {}), ...(updates !== undefined ? { updates } : {}),
    // The one runner is asked, through files in its config folder, to serve what its config says now, and to start again as a new copy between jobs.
    ...(configMode ? {
      reread: fromConfig,
      takeAccount: async (p: Served, now: AccountProduct) => (p.place === undefined ? [] : takeAccount(one.dir, p.place, now, pause)),
      requests: { take: () => take(one.dir) },
      held: (jobs: HeldJob[]) => { try { writeJobs(one.dir, jobs); } catch { /* only for `update --now` */ } },
      restartWanted: () => stagedCopy(started, home),
      ...(switchLater ? { restartAtStart: true } : {}),
      // A service from before its file asked for full speed: macOS slows it and its Chrome down. Registering it again stops this process.
      ...(asService ? { upkeep: {
        afterMs: FULL_SPEED_AFTER_MS, wanted: () => one.manager?.slowed?.(ONE) === true,
        run: (signal: AbortSignal) => toFullSpeed({ manager: one.manager, logFile: runnerLogOf(one.dir), say: log, wait: pause, signal }),
      } } : {}),
      // The lock is waited for a while without stopping the runner; held longer, it says so and the restart is tried again later.
      beforeRestart: async (signal: AbortSignal) => {
        try {
          await switchStagedWaiting(started, home, 30_000, signal);
          return true;
        } catch (err) {
          if (!signal.aborted) log(`Not starting again now: ${err instanceof Error ? err.message : 'the new copy could not be put in place'}`);
          return false;
        }
      },
    } : {}),
  }).finally(() => browsers.end());
  clearTimeout(worksTimer);
  if (configMode) try { writeJobs(one.dir, []); } catch { /* only for `update --now` */ }
  // How this run ended, for a release not yet known to work: a crash counts towards going back to the release before it (installs.ts).
  if (dir !== undefined) endOf(dir, SOURCE, code);
  if (code === UPDATED) {
    const launch = launchOf({ env: started, home, script: SCRIPT });
    // A service that runs the installed copy ends here, and its manager starts it again as the new release (not a successful exit, so launchd's KeepAlive and systemd's
    // Restart=on-failure both do). Anything else runs the new release in its place.
    if (asService && real(launch.script) === real(SCRIPT)) return UPDATED;
    return startInPlace({ argv: ['start', ...argv], env: started, node: process.execPath, launch, log: say, spawn: (c, a, o) => spawn(c, a, o) });
  }
  return asService ? serviceExitOf(code) : code;
}

async function runServe(): Promise<number> {
  let config;
  try {
    config = readServeConfig(process.env);
  } catch (err) {
    log(err instanceof ConfigError ? err.message : 'The runner could not read its settings.');
    return 78;
  }
  // What only a customer's runner has: its own settings, named secrets, and the way to apps on the computer around its container. Hoʻike's own runner is given none of them: a test sign-in comes with the lease of the job that needs it.
  let settings = DEFAULT_RUNNER_SETTINGS;
  let secrets: SecretStore | undefined;
  let hostAccess: HostAccess | undefined;
  if (config.keyType === 'customer') {
    try {
      const loaded = loadSettings(settingsPathOf(process.env));
      if (loaded.problem !== undefined) throw new Error(loaded.problem); // it may name hosts that must stay refused
      settings = loaded.settings;
      secrets = liveSecrets(process.env, log);
      if (inContainer(process.env)) hostAccess = await startHostForwarder({ ports: hostPortsOf(process.env), log });
    } catch (err) {
      log(err instanceof Error ? err.message : 'The runner could not read its settings.');
      return 78;
    }
    if (secrets.names().length > 0) log(`secrets by name: ${secrets.names().join(', ')}`);
    if (hostAccess !== undefined) log(`localhost ports passed on to this computer: ${[...hostAccess.ports].join(', ')}`);
  }
  const abort = new AbortController();
  const browsers = await ownBrowsers({ env: process.env, stop: () => { log('stopping'); abort.abort(); }, log });
  log(`hoike-runner ${BUILD} serving ${config.url} as a ${config.keyType} runner`);
  const client = new RunnerClient({ baseUrl: config.url, key: config.key, behindProxy: config.egressProxy !== undefined, ...(config.egressProxy !== undefined ? { egressProxy: config.egressProxy } : {}) });
  // A customer's runner signs in once per role and site, and keeps the session beside its secrets (PW1).
  const savedSessions = config.keyType === 'customer' ? savedSessionsOf({ HOME: homedir(), ...process.env }) : undefined;
  // Its key's product isn't known here (it may serve a workspace): no session is deleted for a retired role, and none of another product's ever is.
  if (secrets !== undefined) dropRetiredSessions(savedSessions, undefined, await warnMissingSecrets(client, secrets, log), log);
  // The values of test accounts that are no longer wanted go, as `hoike-runner start` has it.
  const accounts = madeAccountsOf({ env: process.env });
  const askAccount = async (): Promise<void> => {
    try {
      const inUse = accounts.inUse();
      const { testAccounts } = await client.account({ inUse }, abort.signal);
      if (testAccounts !== undefined) await settleAccounts(accounts, savedSessions, testAccounts, inUse, log);
    } catch { /* asked again soon; a Hoʻike that doesn't answer, or refuses the key, is said by the claims */ }
  };
  const asking = config.keyType === 'customer' ? setInterval(() => { void askAccount(); }, ACCOUNT_EVERY_MS) : undefined;
  if (asking !== undefined) void askAccount();
  try {
    await serve({
      hoikeUrl: config.url,
      client,
      config, version: VERSION, platform: `${platform()}-${arch()}`, secretValues: () => secrets?.values() ?? {}, ...(SOURCE !== undefined ? { source: SOURCE } : {}),
      execute: makeExecutor({ keyType: config.keyType, version: VERSION, settings, log, maxSessions: config.concurrency, ...(secrets !== undefined ? { secrets } : {}), ...(savedSessions !== undefined ? { savedSessions } : {}), ...(hostAccess !== undefined ? { hostAccess } : {}) }), signal: abort.signal, log,
    });
    return 0;
  } catch (err) {
    if (err instanceof KeyRefused) { log('Hoʻike refused this runner’s key. Make a new one and start the runner again.'); return 77; }
    log(`stopped: ${describeError(err, secrets?.values())}`);
    return 1;
  } finally {
    clearInterval(asking);
    await browsers.end();
    await hostAccess?.close();
  }
}

main(process.argv.slice(2)).then((code) => { process.exitCode = code; }, (err: unknown) => { log(`stopped: ${describeError(err)}`); process.exitCode = 1; });
