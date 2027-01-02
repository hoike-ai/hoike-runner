import { platform, arch } from 'node:os';
import { loadSettings, settingsPathOf } from '../local/settings.js';
import { startWatch, type Watch } from '../local/watch.js';
import { dropForgottenSessions, dropRetiredSessions, warnMissingSecrets } from '../secrets/command.js';
import { harmless } from '../core/printable.js';
import { madeAccountsOf, settleAccounts, type MadeAccounts } from '../secrets/made-accounts.js';
import { savedSessionsOf, type SavedSessions } from '../secrets/saved-sessions.js';
import { liveSecrets } from '../secrets/live.js';
import type { SecretStore } from '../secrets/store.js';
import { KeyRefused, RequestRefused, RunnerClient } from '../serve/client.js';
import { ConfigError } from '../serve/config.js';
import { describeError } from '../serve/describe-error.js';
import type { AccountProduct, Job } from '../contract/index.js';
import { jobFailed, makeExecutor, type ExecutorDeps } from '../serve/execute.js';
import { Pool, serve, type JobExecutor, type ServeOptions } from '../serve/serve.js';
import { findAgentBrowser, findChrome, readStartOptions, thisMachine, waitForApp, type AppCheck, type Machine, type StartOptions } from './preflight.js';
import { LOOK_EVERY_MS, type HeldJob, type Taken } from './requests.js';

// `hoike-runner start`: what a person runs on their own computer, next to their app. It checks what `serve` takes for granted (Chrome, agent-browser, an app that answers), says
// plainly what is wrong, and then serves as a customer's runner. Started by setup's service with no arguments, it serves every product in the runner's config, in one process.

type Client = ServeOptions['client'] & { signInNames?: RunnerClient['signInNames']; account?: RunnerClient['account'] };
/** What `serve` may ask of Hoʻike besides a claim, each passed on as it is. All of them, or this doesn't compile: one left out is a thing the runner silently can't do. */
const PASSED_ON = Object.keys({
  heartbeat: true, events: true, session: true, ownSignIn: true, inbox: true, sendPicture: true, sendRecording: true, live: true, frame: true, release: true,
} satisfies Record<Exclude<keyof ServeOptions['client'], 'claim'>, true>) as Array<Exclude<keyof ServeOptions['client'], 'claim'>>;
const passedOn = (inner: Client): Omit<Client, 'claim'> =>
  Object.fromEntries(PASSED_ON.flatMap((name) => { const call = inner[name] as ((...a: unknown[]) => unknown) | undefined; return call === undefined ? [] : [[name, call.bind(inner)]]; })) as Omit<Client, 'claim'>;

/** How often each product's Hoʻike is asked what the account says of it. Well within the time Hoʻike keeps what a runner says of why it takes no work. */
export const ACCOUNT_EVERY_MS = 30_000;

export interface StartDeps {
  argv: readonly string[];
  /** Changed in place: the key is taken out, and Chrome's path put in for the browser. */
  env: NodeJS.ProcessEnv;
  version: string;
  /** The version and build as a person reads them in the log (`update/build.ts`). Default: `version`. */
  build?: string;
  nodeVersion: string;
  log: (line: string) => void;
  /** Where the address of the `--watch` page is said, once: the terminal. Default: `log`. */
  announce?: (line: string) => void;
  /** The file `log` writes to, when it is one. */
  logFile?: string | undefined;
  signal: AbortSignal;
  /** Seams for tests. */
  machine?: Machine;
  check?: (app: URL) => Promise<AppCheck>;
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  client?: (options: StartOptions) => Client;
  /** Where signed-in sessions are kept (PW1). Default: beside the secrets, from `env`. */
  savedSessions?: SavedSessions;
  /** The source commit stamped into this release, and how it updates itself (`serve`'s). */
  source?: string;
  updates?: ServeOptions['updates'];
  /** Every product the runner serves, from its config. Absent: the one product `argv` and the environment name. */
  products?: Served[];
  /** Called at each answer from a product's Hoʻike that isn't a refusal. */
  claimed?: (product: Served | undefined) => void;
  /** Seams for tests: a browser in place of agent-browser, and the address check. */
  executor?: Pick<ExecutorDeps, 'createDriver' | 'lookup'>;
  /** A seam for tests: the executor itself. */
  execute?: JobExecutor;
  /** The release number stamped into this release, sent with each claim. */
  release?: number;
  /** The products the config lists now: read again at each reload request. */
  reread?: () => Served[];
  /** Brings a product's record in the config in line with the account, and gives what changed, in words. Something did: the config is read again and served. */
  takeAccount?: (product: Served, now: AccountProduct) => Promise<string[]>;
  /** A seam for tests: how often the account is asked. */
  accountEveryMs?: number;
  /** What other commands ask of this runner while it runs (`requests.ts`), looked at once it serves and then every `everyMs`. */
  requests?: { take: () => Taken; everyMs?: number };
  /** Whether a new copy is waiting to be put in place. False: a restart asked for has nothing to start as (the start put it in place already), and is done. */
  restartWanted?: () => boolean;
  /**
   * Called with no job held, before a restart someone asked for: puts the new copy in place. False: it can't now (it said why); the runner goes on as it is, and tries again
   * after `restartRetryMs` (default 30 seconds, doubling up to 10 minutes). `signal`: the runner is stopping, and it gives up.
   */
  beforeRestart?: (signal: AbortSignal) => boolean | Promise<boolean>;
  restartRetryMs?: number;
  /** A new copy is waiting that the start couldn't put in place: once it serves, it restarts as if asked to, with the same retries. */
  restartAtStart?: boolean;
  /** Something to do to the runner itself, once: when it has been up for `afterMs` and it is still `wanted`, `run` gets the runner with no job held, and none is taken meanwhile. */
  upkeep?: { afterMs: number; wanted: () => boolean; run: (signal: AbortSignal) => Promise<void> };
  /** Told the jobs held now, at each change (`hoike-runner update --now` says which it cuts off). */
  held?: (jobs: HeldJob[]) => void;
}

/** The exit code of a runner that installed a new release: whoever started it starts the new one (a service manager restarts it; `start` in a terminal runs it in its place). */
export const UPDATED = 75;

/**
 * One product this runner serves, from its config: the product's key (its log lines start with it), its id (absent in a record from before it was kept), its Hoʻike, its app,
 * and the file its runner key is in.
 */
export interface Served { name: string; productId?: string; hoike: string; app: string; keyFile: string; place?: string }

/** One product, ready to serve. */
interface Product { name: string; options: StartOptions; prefix: string; served?: Served }

/** Which product a loop is for, whatever changes in its record. */
const idOf = (p: Product): string => p.served?.place ?? `${p.served?.hoike ?? ''} ${p.name}`;

/** Whether `b` is served otherwise than `a`: another key, Hoʻike, app or id. */
const changed = (a: Product, b: Product): boolean =>
  a.name !== b.name || a.options.config.key !== b.options.config.key || a.options.config.url !== b.options.config.url || a.options.app.href !== b.options.app.href
  || a.served?.productId !== b.served?.productId;

/** The products of the config, ready to serve; each that can't be is said and left out. */
function productsOf(served: readonly Served[], env: NodeJS.ProcessEnv, log: (line: string) => void): Product[] {
  const keys = served.map((p) => p.name);
  const out: Product[] = [];
  for (const p of served) {
    // The product's key, unless two products from different Hoʻikes have the same one: then its Hoʻike too.
    const name = keys.filter((k) => k === p.name).length > 1 ? `${p.name}@${new URL(p.hoike).host}` : p.name;
    try {
      const { HOIKE_RUNNER_KEY: _key, HOIKE_RUNNER_KEY_FILE: _file, ...rest } = env;
      out.push({ name, options: readStartOptions(['--hoike', p.hoike, '--app', p.app], { ...rest, HOIKE_RUNNER_KEY_FILE: p.keyFile }), prefix: `[${name}] `, served: p });
    } catch (err) {
      log(`[${name}] ${err instanceof ConfigError ? err.message : 'The runner could not read its settings for this product.'} Run setup for it again.`);
    }
  }
  return out;
}

/**
 * Runs until stopped. Resolves to the exit code: 0 stopped, 75 a new release is installed, 77 the key was refused, 78 something to fix first, 1 anything else.
 * With `products`, serves each of them, one claim loop each against its own Hoʻike with its own key, sharing the places for jobs (`HOIKE_RUNNER_CONCURRENCY`). A product whose
 * key is refused stops alone; the others go on. Without, serves the one product its arguments name.
 * With `requests`, its config is read again when it is asked to, and it serves what it says from then on: a product added starts, one taken away (or changed) finishes the job it
 * holds and asks for no more, and every other product's jobs go on. A restart it is asked for waits until no product holds a job.
 */
export async function startRunner(deps: StartDeps): Promise<number> {
  const { env, log } = deps;
  if (Number(deps.nodeVersion.split('.')[0]) < 22) {
    log(`The runner needs Node 22 or newer, and this is Node ${deps.nodeVersion}. Get it from https://nodejs.org/ and run this again.`);
    return 78;
  }
  const watching = deps.argv.includes('--watch');
  if (watching && env['HOIKE_RUNNER_TYPE']?.trim() === 'hosted') {
    log('Hoʻike’s own runner takes no --watch: it is for a runner on your own computer.');
    return 78;
  }
  let products: Product[];
  if (deps.products === undefined) {
    try {
      products = [{ name: '', options: readStartOptions(deps.argv, env), prefix: '' }];
    } catch (err) {
      log(err instanceof ConfigError ? err.message : 'The runner could not read what it was given.');
      return 78;
    }
  } else {
    products = productsOf(deps.products, env, log);
    if (products.length === 0) {
      log(deps.products.length === 0 ? 'This computer isn’t set up for any product. Run the setup command Hoʻike gives you.' : 'The runner has no product it can serve.');
      return 78;
    }
  }
  // Each key is in its product's options now. Nothing this process starts (agent-browser, Chrome) has any use for one.
  delete env['HOIKE_RUNNER_KEY'];
  delete env['HOIKE_RUNNER_KEY_FILE'];

  const loaded = loadSettings(settingsPathOf(env));
  if (loaded.problem !== undefined) { log(loaded.problem); return 78; }
  let secrets: SecretStore;
  try {
    secrets = liveSecrets(env, log);
  } catch (err) {
    log(err instanceof Error ? err.message : 'The runner could not read its secrets.');
    return 78;
  }

  const machine = deps.machine ?? thisMachine(env);
  const chrome = findChrome(machine);
  if (!chrome.ok) { log(chrome.problem); return 78; }
  env['CHROME_PATH'] = chrome.path;
  env['AGENT_BROWSER_EXECUTABLE_PATH'] = chrome.path;
  const agentBrowser = await findAgentBrowser(machine);
  if (!agentBrowser.ok) { log(agentBrowser.problem); return 78; }

  // One place count for the whole runner: every product's jobs share it, and so do the browsers they open.
  const concurrency = products[0]!.options.config.concurrency;
  const pool = new Pool(concurrency);
  const savedSessions = deps.savedSessions ?? savedSessionsOf(env);
  const accounts = madeAccountsOf({ env });
  // One page for the whole runner, on this computer only.
  let watch: Watch | undefined;
  if (watching) {
    try { watch = await startWatch(); } catch { log('The page for --watch could not be opened on this computer.'); return 78; }
    (deps.announce ?? log)(harmless(`Watch runs on this computer: ${watch.address}`));
  }
  // One executor for every product: a job sees only its own product's secrets (`secretsAt`, in the executor), whichever loop claimed it.
  const execute = deps.execute ?? makeExecutor({ keyType: 'customer', version: deps.version, env, settings: loaded.settings, secrets, accounts, log, logFile: deps.logFile, maxSessions: concurrency, ...(watch !== undefined ? { watch } : {}), ...(savedSessions !== undefined ? { savedSessions } : {}), ...deps.executor });
  if (secrets.names().length > 0) log(`secrets by name: ${secrets.names().join(', ')}`);
  if (deps.products !== undefined) log(`Hoʻike runner ${deps.build ?? deps.version}. Serving ${products.map((p) => `${p.name} (${p.options.app.origin})`).join(', ')} in ${chrome.path}.`);

  // The first loop to end with a new release installed ends the others: the runner starts again as that release.
  const all = new AbortController();
  const stopAll = (): void => { all.abort(); };
  deps.signal.addEventListener('abort', stopAll, { once: true });

  // The jobs held now, by every product.
  const heldJobs = new Map<string, HeldJob>();
  const track = async (name: string, job: Job, run: () => Promise<void>): Promise<void> => {
    heldJobs.set(job.jobId, { product: name, jobId: job.jobId, kind: job.kind, since: new Date().toISOString() });
    deps.held?.([...heldJobs.values()]);
    try { await run(); } finally { heldJobs.delete(job.jobId); deps.held?.([...heldJobs.values()]); }
  };
  const takeAccount = async (p: Product, now: AccountProduct): Promise<void> => {
    if (p.served === undefined) return;
    const lines = await deps.takeAccount?.(p.served, now) ?? [];
    for (const line of lines) log(`${p.prefix}${line}`);
    if (lines.length > 0) reload();
  };
  const shared: Shared = { pool, execute, savedSessions, accounts, secrets, chromePath: chrome.path, signal: all.signal, track, takeAccount };

  // Every loop still going (one being drained among them), and the one serving each product now.
  const going = new Set<Promise<number>>();
  const serving = new Map<string, { product: Product; drain: AbortController }>();
  // A product whose loop ended by itself (its key refused), with the key it had: started again only once setup gives it another.
  const ended = new Map<string, string>();
  const codes: number[] = [];
  let changing = false;
  let settle!: () => void;
  const settled = new Promise<void>((r) => { settle = r; });
  const check = (): void => { if (going.size === 0 && !changing) settle(); };
  const launch = (p: Product): void => {
    const drain = new AbortController();
    const id = idOf(p);
    serving.set(id, { product: p, drain });
    const loop = serveOne(deps, p, { ...shared, drain: drain.signal }).then((code) => {
      going.delete(loop);
      if (serving.get(id)?.drain === drain) { serving.delete(id); ended.set(id, p.options.config.key); }
      // A loop drained on purpose ended as it was asked to: its code says nothing of the runner.
      if (!drain.signal.aborted) codes.push(code);
      if (code === UPDATED) all.abort();
      check();
      return code;
    });
    going.add(loop);
  };
  for (const p of products) launch(p);

  /** Serves what the config says now. Answers why not when it didn't. */
  const reload = (): string | undefined => {
    if (deps.reread === undefined) return 'this runner doesn’t read its config again while it runs';
    if (all.signal.aborted) return 'the runner is stopping';
    changing = true;
    try {
      let read: Served[];
      try { read = deps.reread(); } catch { log('The runner couldn’t read its config again; it goes on as it was.'); return 'the runner couldn’t read its config again'; }
      const wanted = productsOf(read, env, log);
      const redone = new Set<string>();
      for (const [id, s] of serving) {
        const now = wanted.find((w) => idOf(w) === id);
        if (now !== undefined && !changed(s.product, now)) continue;
        serving.delete(id);
        s.drain.abort();
        if (now === undefined) log(`${s.product.prefix}Not serving it any more: the job it holds, if any, finishes first.`);
        else redone.add(id);
      }
      for (const w of wanted) {
        const id = idOf(w);
        if (serving.has(id) || ended.get(id) === w.options.config.key) continue;
        const again = ended.delete(id) || redone.has(id);
        launch(w);
        log(`${w.prefix}${again ? `Serving it again with what changed, testing ${w.options.app.origin}.` : `Serving it now, testing ${w.options.app.origin}.`}`);
      }
      return undefined;
    } finally {
      changing = false;
      check();
    }
  };

  // A restart asked for: once no product holds a job, the new copy goes in place and the runner ends to start as it. One that can't be put in place now is tried again later:
  // a restart asked for is never dropped while the runner runs (and a runner that stops meanwhile puts the copy in place as it starts).
  let restarting = false;
  let restartAsked = false;
  let retryIn = deps.restartRetryMs ?? 30_000;
  let retry: NodeJS.Timeout | undefined;
  const restart = async (): Promise<void> => {
    if (restartAsked || all.signal.aborted) return;
    if (deps.restartWanted?.() === false) return;
    restartAsked = true;
    log('A new copy of the runner is installed: it starts again as it once no product holds a job, and takes no new job meanwhile.');
    let switched = false;
    try {
      await pool.alone(async () => {
        if (all.signal.aborted) return;
        if (!(await (deps.beforeRestart?.(all.signal) ?? true))) return;
        switched = true;
        restarting = true;
        all.abort();
      });
    } catch (err) {
      log(`Not starting again now: ${err instanceof Error ? err.message : 'the new copy could not be put in place'}`);
    }
    if (switched || all.signal.aborted) return;
    log(`It tries again to start as the new copy in ${String(Math.round(retryIn / 1000))} seconds, and takes jobs meanwhile.`);
    retry = setTimeout(() => { restartAsked = false; void restart(); }, retryIn);
    retry.unref?.();
    retryIn = Math.min(retryIn * 2, 10 * 60_000);
  };

  let looking: NodeJS.Timeout | undefined;
  if (deps.requests !== undefined) {
    const { requests } = deps;
    // What was asked while it started is done now, as what is asked from now on: reading the config again changes nothing that is so already.
    const look = (): void => {
      let got: Taken;
      try { got = requests.take(); } catch { return; }
      // Said done only once it serves the config; otherwise said failed, and whoever asked starts it again.
      if (got.reload) {
        const why = reload();
        if (why === undefined) got.done?.('reload'); else got.failed?.('reload', why);
      }
      if (got.restart) { void restart(); got.done?.('restart'); }
    };
    look();
    looking = setInterval(look, requests.everyMs ?? LOOK_EVERY_MS);
    looking.unref?.();
  }
  if (deps.restartAtStart === true) void restart();

  const { upkeep } = deps;
  const keptUp = upkeep === undefined ? undefined : setTimeout(() => {
    void (async () => {
      if (all.signal.aborted || !upkeep.wanted()) return;
      await pool.alone(async () => { if (!all.signal.aborted) await upkeep.run(all.signal); });
    })().catch((err: unknown) => { log(`The runner goes on as it is: ${describeError(err)}`); });
  }, upkeep.afterMs);
  keptUp?.unref();

  await settled;
  await watch?.close();
  clearTimeout(keptUp);
  clearInterval(looking);
  clearTimeout(retry);
  deps.signal.removeEventListener('abort', stopAll);
  if (restarting || codes.includes(UPDATED)) return UPDATED;
  if (deps.signal.aborted) return 0;
  // Every product stopped for its own reason: the one a person most needs to act on.
  for (const c of [77, 78, 1]) if (codes.includes(c)) return c;
  return 0;
}

interface Shared {
  pool: Pool;
  execute: JobExecutor;
  savedSessions: SavedSessions | undefined;
  accounts: MadeAccounts;
  secrets: SecretStore;
  chromePath: string;
  signal: AbortSignal;
  /** Aborted: this loop asks for no more work, and ends once its jobs are over. */
  drain?: AbortSignal;
  track: (name: string, job: Job, run: () => Promise<void>) => Promise<void>;
  /** Told what the account says of a product now: served otherwise from then on, when that changed. */
  takeAccount: (product: Product, now: AccountProduct) => Promise<void>;
}

/** One product's claim loop, its lines starting with its key. Resolves to its exit code, as `startRunner`'s. */
async function serveOne(deps: StartDeps, product: Product, shared: Shared): Promise<number> {
  const { options, prefix } = product;
  const { config, app } = options;
  const log = (line: string): void => { deps.log(`${prefix}${line}`); };
  const one = deps.products === undefined;
  const looping = shared.drain !== undefined ? AbortSignal.any([shared.signal, shared.drain]) : shared.signal;
  // Why this product's work waits. Hoʻike is told at once: it passes that on to whoever waits for this runner.
  let waitingFor: string | undefined;
  const onProblem = (problem: string | undefined): void => {
    waitingFor = problem;
    if (problem !== undefined) void askAccount();
  };
  const wait = (): Promise<boolean> => waitForApp(app, { signal: looping, log, onProblem, ...(deps.check ? { check: deps.check } : {}), ...(deps.sleep ? { sleep: deps.sleep } : {}) });
  const productId = product.served?.productId;
  // The loop of one product runs that product's jobs only: a job naming another is never run, and never sees its secrets or sessions.
  const execute: JobExecutor = async (job, run) => {
    const asked = job.target.product.id;
    if (productId !== undefined && asked !== productId) {
      log(`job ${job.jobId}: not run: it is for product ${asked}, and this runner serves ${productId} here with this key`);
      await run.emit(jobFailed(job, 'wrong_product', `This runner serves product ${productId} with the key that claimed this job, and the job is for product ${asked}. It was not run.`));
      return;
    }
    await shared.track(product.name, job, () => shared.execute(job, run));
  };

  const inner = deps.client?.(options) ?? new RunnerClient({ baseUrl: config.url, key: config.key, behindProxy: config.egressProxy !== undefined, ...(config.egressProxy !== undefined ? { egressProxy: config.egressProxy } : {}) });
  // Asked apart from the claims: a runner whose app isn't answering makes none, and the address may be what changed.
  // The product the account is of: as the config has it, else as the account last named it.
  let accountId = productId;
  const askAccount = async (): Promise<void> => {
    if (inner.account === undefined || looping.aborted) return;
    try {
      const asOf = Date.now();
      const inUse = shared.accounts.inUse(productId);
      const { product: now, ownSessions, testAccounts } = await inner.account({ waitingFor, inUse }, looping);
      if (testAccounts !== undefined) await settleAccounts(shared.accounts, shared.savedSessions, testAccounts, inUse, log);
      if (looping.aborted) return;
      // Hoʻike names no product while the visitor's app has no address: what a person said to forget goes all the same.
      accountId = now?.id ?? accountId;
      if (ownSessions !== undefined && accountId !== undefined) dropForgottenSessions(shared.savedSessions, accountId, ownSessions, asOf, log);
      if (now === undefined) return;
      await shared.takeAccount(product, now);
    } catch { /* asked again soon; a Hoʻike that doesn't answer, or refuses the key, is said by the claims */ }
  };
  let connected = false;
  let refusal: string | undefined;
  const client: Client = {
    ...passedOn(inner),
    claim: async (req, signal) => {
      // Work waits in Hoʻike while the app is down, instead of being taken and failing here.
      if (!(await wait())) throw new Error('stopped');
      let answer;
      try {
        answer = await inner.claim(req, signal);
      } catch (err) {
        connected = false; // `serve` says why; "Connected" is said again when it is.
        throw err;
      }
      if (answer.status === 'refused') refusal = answer.code;
      else {
        deps.claimed?.(product.served);
        if (!connected) {
          log(one ? `Connected to ${config.url}. Waiting for work; leave this window open. Press Ctrl+C to stop.` : `Connected to ${config.url}, testing ${app.origin}. Waiting for work.`);
          connected = true;
          // The other states (updating, update available, too old) are said by `serve`, which acts on them.
          if (deps.source !== undefined && answer.update === undefined) log(`This runner is up to date (release ${deps.source.slice(0, 12)}).`);
        }
      }
      return answer;
    },
  };

  if (one) log(`Hoʻike runner ${deps.build ?? deps.version}. Testing ${app.origin} in ${shared.chromePath}.`);
  // It signs in once per role and site, and keeps the session beside its secrets (PW1). Only this product's are looked at: the others' Hoʻikes say what theirs need.
  const own = productId !== undefined && product.served !== undefined ? { id: productId, key: product.served.name } : undefined;
  dropRetiredSessions(shared.savedSessions, own, await warnMissingSecrets({ ...(inner.signInNames !== undefined ? { signInNames: () => inner.signInNames!() } : {}) }, shared.secrets, log), log);
  void askAccount();
  const asking = setInterval(() => { void askAccount(); }, deps.accountEveryMs ?? ACCOUNT_EVERY_MS);
  asking.unref();
  try {
    const served = await serve({
      client, config, version: deps.version, platform: `${platform()}-${arch()}`,
      execute, signal: shared.signal, log, hoikeUrl: config.url, pool: shared.pool, secretValues: () => shared.secrets.values(),
      ...(shared.drain !== undefined ? { drain: shared.drain } : {}),
      ...(deps.sleep ? { sleep: deps.sleep } : {}),
      ...(deps.source !== undefined ? { source: deps.source } : {}),
      ...(deps.release !== undefined ? { release: deps.release } : {}),
      ...(deps.updates !== undefined ? { updates: deps.updates } : {}),
    });
    if (served.updated !== undefined) { log(`Installed the runner release ${served.updated}. Starting it…`); return UPDATED; }
    return 0;
  } catch (err) {
    if (err instanceof KeyRefused) {
      log(one
        ? 'Hoʻike refused this runner’s key: it was revoked, or it is wrong or incomplete. Make a new one in Hoʻike, on Runners, and run the new command.'
        : 'Hoʻike refused this product’s runner key: it was revoked, or it is wrong. The runner goes on for the other products. Run setup for this one again for a new key.');
      return 77;
    }
    if (err instanceof RequestRefused && refusal === 'runner_too_old') {
      // Only a runner that is no release (run from source) ends for this: a release goes on trying to update itself (`serve`).
      log('This runner is too old for Hoʻike now. Copy the command from Hoʻike and run it again to get the current one.');
      return 1;
    }
    log(`The runner stopped: ${describeError(err, shared.secrets.values())}`);
    return 1;
  } finally {
    clearInterval(asking);
  }
}
