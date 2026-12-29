import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { acceptJob, jobSecrets, type AcceptContext, type FinishedEvent, type Job, type JobEvent, type RunnerKeyType } from '../contract/index.js';
import { DEFAULT_RUNNER_SETTINGS, sitesWritten, type RunnerSettings } from '../contract/safety.js';
import { CONTRACT_VERSION } from '../contract/version.js';
import { runJob } from '../job/run.js';
import { PageUnsettledError } from '../medium/browser/settle.js';
import type { HostAccess } from '../net/host-forwarder.js';
import { withSecretPathSegments } from '../replay/scrub.js';
import { measurementInitParts } from '../review/measure/init-parts.js';
import type { SavedSessions } from '../secrets/saved-sessions.js';
import { jobSecretsOf, secretsAt, type SecretStore } from '../secrets/store.js';
import { allProducts, configDirOf } from '../setup/files.js';
import { Unreachable, openSessionBrowser, type SessionBrowser, type SessionDriverFactory } from '../session/browser.js';
import { PreviewProtected, cannotOpenPreview, sentence } from '../session/preview-access.js';
import { redactSecrets } from '../session/redact.js';
import { SessionService, type SessionEnd } from '../session/service.js';
import { BrowserStopped, NotSent, browserStopped, loadNow, type Load, type Phase } from '../session/stopped.js';
import { SignInFailed, cannotSignIn } from '../session/sign-in.js';
import { secretsForJob } from '../secrets/named-secrets.js';
import { LoginServicesError, cannotUseLoginService, loadLoginServices, loginServiceFor, type LoginService, type LoginServices } from '../session/login-service.js';
import { cannotTypeStepSecrets, secretNamesOf } from '../secrets/step-secrets.js';
import type { JobExecutor, JobRun } from './serve.js';
import { serveSession, sessionEnds } from './session.js';
import { KEEP_MS, errorInFull, keepFolder, keepTidy, resultHere, saidHere, type Here } from './stopped-log.js';

// The runner's own job execution: check the job again (section 6: refused on both sides), open a fresh guarded browser, sign in, run the runner half, close the browser.
// Journeys, sweeps, crawls and sign-in checks are done here, and a live session in `session.ts`.
// A customer's runner signs in with the secrets it was started with. Hoʻike's own has none: it uses the values that came with the job's lease, for that job and no other.

export interface ExecutorDeps {
  keyType: RunnerKeyType;
  version: string;
  /** Seams for tests: a driver in place of agent-browser, and the address check. */
  createDriver?: SessionDriverFactory;
  lookup?: AcceptContext['lookup'];
  env?: NodeJS.ProcessEnv;
  /** Where live sessions' browsers are kept. Default: one of this executor's own. A seam for tests. */
  sessions?: (onEnd: (end: SessionEnd) => void) => SessionService;
  maxSessions?: number;
  /** How busy this computer is. A seam for tests. */
  load?: () => Load;
  /** This runner's own settings: which sites are live, which hosts are production. */
  settings?: RunnerSettings;
  /** The secrets a sign-in recipe or a step may name. A customer's runner only. */
  secrets?: SecretStore;
  /** Where a customer's runner keeps signed-in sessions, to sign in once per role and site (PW1). Hoʻike's own runner keeps none. */
  savedSessions?: SavedSessions;
  /** How long a reused session has to show it is signed in. A seam for tests. */
  reuseCheckMs?: number;
  /** This computer's sign-in file. Default: read from `env` for each job (`loadLoginServices`). A customer's runner only. */
  loginServices?: () => LoginServices | undefined;
  /** In a container: the way to apps on the computer around it. */
  hostAccess?: HostAccess;
  /** The products this computer's setup recorded (id and key), to match a sign-in file entry's `products`. Default: read from `env`'s config folder. A seam for tests. */
  products?: () => ReadonlyArray<{ id?: string | undefined; key: string }>;
  /** This computer's log. A customer's runner writes there, in full, the errors a reason only names. Hoʻike's own runner never does: its log is Hoʻike's, and the words can be a customer's page. */
  log?: ((line: string) => void) | undefined;
  /** The file that log is, for a reason to point to. Absent: it is not in one (a runner in a terminal). */
  logFile?: string | undefined;
}

/** The products setup recorded in this user's config folder. Only `env` says where it is, as for the sign-in file. */
const setUpProducts = (env: NodeJS.ProcessEnv): Array<{ id?: string; key: string }> =>
  !env['XDG_CONFIG_HOME']?.trim() && !env['HOME']?.trim() ? [] : allProducts(configDirOf(env, env['HOME']?.trim() ?? '')).map(({ record }) => ({ key: record.product, ...(record.productId !== undefined ? { id: record.productId } : {}) }));

/** The names a job's product goes by on this computer: its id, and the key setup recorded for that id. */
function productNamesOf(id: string, products: () => ReadonlyArray<{ id?: string | undefined; key: string }>): string[] {
  let known: ReadonlyArray<{ id?: string | undefined; key: string }> = [];
  try { known = products(); } catch { /* the id alone */ }
  return [id, ...known.filter((p) => p.id === id).map((p) => p.key)];
}

const NO_USAGE: FinishedEvent['usage'] = { browserSeconds: 0, bytesCaptured: 0, bytesUploaded: 0, picturesTaken: 0, picturesKept: 0 };

const stepsOf = (job: Job): number => (job.kind === 'journey' || job.kind === 'sweep' ? job.work.steps.length : 0);

/** The error result of a job that was not run, or stopped: `error` is its code, `reason` the words for whoever reads the run. */
export const jobFailed = (job: Job, error: string, reason: string): FinishedEvent => failed(job, error, reason);

function failed(job: Job, error: string, reason: string): FinishedEvent {
  const steps = stepsOf(job);
  return { contract: CONTRACT_VERSION, jobId: job.jobId, type: 'finished', at: Date.now(), status: 'error', summary: { steps, error, reason }, usage: NO_USAGE };
}

/**
 * One writing journey at a time per site. Hoʻike already holds the second one back; this is the runner's own wall, for a job that comes anyway. A job takes all its sites at
 * once or waits, so two can't each hold what the other needs. Answers undefined when the wait was given up.
 */
export function siteTurns(): (sites: readonly string[], signal: AbortSignal) => Promise<(() => void) | undefined> {
  const busy = new Set<string>();
  const waiting = new Set<() => void>();
  return async (sites, signal) => {
    while (sites.some((s) => busy.has(s))) {
      if (signal.aborted) return undefined;
      await new Promise<void>((resolve) => {
        const done = (): void => { waiting.delete(done); signal.removeEventListener('abort', done); resolve(); };
        waiting.add(done);
        signal.addEventListener('abort', done, { once: true });
      });
    }
    if (signal.aborted) return undefined;
    for (const s of sites) busy.add(s);
    return () => {
      for (const s of sites) busy.delete(s);
      for (const wake of [...waiting]) wake();
    };
  };
}

export function makeExecutor(deps: ExecutorDeps): JobExecutor {
  const env = deps.env ?? process.env;
  const settings = deps.settings ?? DEFAULT_RUNNER_SETTINGS;
  const ownSecrets = deps.keyType === 'customer' ? deps.secrets : undefined;
  const ends = sessionEnds();
  const productNames = (id: string): string[] => productNamesOf(id, deps.products ?? (() => setUpProducts(env)));
  /** A product as a person's command line names it: its key when this computer was set up for it, else its id. */
  const productNamed = (id: string): string => productNames(id).at(-1)!;
  const here = (): Here => ({ load: (deps.load ?? loadNow)(), logFile: log !== undefined ? deps.logFile : undefined });
  const log = deps.keyType === 'customer' ? deps.log : undefined;
  const tidy = deps.keyType === 'customer' ? keepTidy() : () => undefined;
  const turn = siteTurns();
  const sessions = deps.sessions?.(ends.onEnd) ?? new SessionService({
    keyType: deps.keyType, env, settings, secrets: ownSecrets, productNamed, onEnd: ends.onEnd,
    ...(deps.keyType === 'customer' ? {
      stopped: (jobId: string, err: unknown, values: Readonly<Record<string, string>>, message: string): string => {
        log?.(`job ${jobId}: its session's browser failed: ${errorInFull(err, values)}`);
        return saidHere(message, here());
      },
    } : {}),
    ...(deps.createDriver !== undefined ? { createDriver: deps.createDriver } : {}), ...(deps.lookup !== undefined ? { lookup: deps.lookup } : {}),
    ...(deps.hostAccess !== undefined ? { hostAccess: deps.hostAccess } : {}), ...(deps.maxSessions !== undefined ? { maxSessions: deps.maxSessions } : {}),
  });
  // Whatever a job says of an address leaves out the segments its environment calls secret.
  return (claimed, run) => withSecretPathSegments(claimed.target.secretPathSegments, () => execute(claimed, run));

  async function execute(claimed: Job, run: JobRun): Promise<void> {
    const given = deps.keyType === 'customer' ? ownSecrets : run.secrets;
    // This job's own: every saved value, and the values of a session from the login service once it has one.
    const held = given !== undefined ? jobSecretsOf(given) : undefined;
    // The last wall: nothing with a secret's value in it leaves this computer. The browser's own wall took it out of everything the page said already.
    const emit = (e: JobEvent): Promise<void> => run.emit(held === undefined ? e : redactSecrets(e, held.values()));
    // A session's answers are cleaned by the service; what is said of the session itself goes through `emit`.
    if (claimed.kind === 'session') return serveSession(claimed, { emit, exchange: run.exchange, signal: run.signal, get lost() { return run.lost; } }, { sessions, ends, version: deps.version, where: deps.keyType });
    // Check it again here, with this runner's own idea of what it is. The key type is the runner's configuration, never the job.
    // The hosted runner opens nothing without its egress proxy, the wall that refuses private addresses (a session checks the same in its service).
    const behindProxy = (env['HOIKE_EGRESS_PROXY'] ?? '').trim() !== '';
    if (deps.keyType === 'hosted' && !behindProxy) {
      await emit(failed(claimed, 'runner_error', 'Hoʻike’s own runner opens no browser without its egress proxy (HOIKE_EGRESS_PROXY).'));
      return;
    }
    const accepted = await acceptJob(claimed, { keyType: deps.keyType, settings, deferWithoutDns: deps.keyType === 'hosted' && behindProxy, ...(deps.lookup ? { lookup: deps.lookup } : {}) });
    if (!accepted.ok) {
      await emit(failed(claimed, accepted.code, accepted.message));
      return;
    }
    const job = accepted.job;
    // A customer's secret saved for other products or another environment is, for this job, one that is not saved: the same words, the same code, before any browser opens.
    const secrets = held !== undefined && deps.keyType === 'customer' ? secretsAt(held, { product: job.target.product.id, environment: job.target.environment.id }) : held;
    // A customer's runner may get this role's session from the login service instead of typing the recipe (`session/login-service.ts`). Its file is read for each job.
    let loginService: LoginService | undefined;
    if (deps.keyType === 'customer' && job.signIn.how === 'recipe') {
      try {
        loginService = loginServiceFor(job, deps.loginServices !== undefined ? deps.loginServices() : loadLoginServices(env), productNames(job.target.product.id));
      } catch (err) {
        await emit(failed(job, 'cannot_sign_in', err instanceof LoginServicesError ? err.message : 'This computer’s sign-in file could not be read.'));
        return;
      }
    }
    // A protected preview is opened with a secret of this computer's own. Without it nothing here could pass, and nothing would be the app's fault.
    const locked = cannotOpenPreview(job.target.previewAccess, secrets);
    if (locked !== undefined) {
      await emit(failed(job, 'preview_protected', sentence(locked)));
      return;
    }
    // The login service's secrets are named by this computer's own sign-in file, not by the job. A recipe sees only the secrets the job lists; every value still redacts what is sent (`emit`).
    const unable = loginService !== undefined ? cannotUseLoginService(loginService, secrets) : cannotSignIn(job, deps.keyType, secrets !== undefined ? secretsForJob(secrets, jobSecrets(job)) : undefined, { product: productNamed(job.target.product.id) });
    if (unable !== undefined) {
      await emit(failed(job, 'cannot_sign_in', `${unable.charAt(0).toUpperCase()}${unable.slice(1)}.`));
      return;
    }
    // A journey's own steps may type named secrets: each one is checked here, by name, before a browser opens. Hoʻike's own runner types none yet.
    const stepSecrets = job.kind === 'journey' || job.kind === 'sweep' ? secretNamesOf(job.work.steps) : [];
    const lacking = cannotTypeStepSecrets(stepSecrets, deps.keyType, secrets, jobSecrets(job), job.target.allowedOrigins);
    if (lacking !== undefined) {
      await emit(failed(job, 'missing_secrets', `${lacking.charAt(0).toUpperCase()}${lacking.slice(1)}.`));
      return;
    }

    const release = job.safety.writes === 'open' ? await turn(sitesWritten([...job.target.allowedOrigins, ...job.safety.rules.identityOrigins]), run.signal) : () => undefined;
    if (release === undefined) {
      if (!run.lost) await emit({ ...failed(job, '', ''), summary: { steps: stepsOf(job), cancelled: true, cancelledAt: 0, failed: false, failedSteps: [] } });
      return;
    }

    // A fresh browser and a fresh temporary folder for this job, and nothing of it left behind when it passes. A customer's runner keeps the folder of one that didn't for a day.
    const dir = mkdtempSync(join(tmpdir(), 'hoike-job-'));
    /** The errors that say why this job did not pass, and its result as it was sent. */
    const errors = new Set<unknown>();
    const heard = (err: unknown): void => { if (!run.signal.aborted) errors.add(err); };
    let result: FinishedEvent | undefined;
    const send = (e: JobEvent): Promise<void> => {
      if (e.type !== 'finished') return emit(e);
      result = e;
      return emit(deps.keyType === 'customer' && (errors.size > 0 || e.status === 'error') ? resultHere(e, { load: here().load, logFile: errors.size > 0 ? here().logFile : undefined }) : e);
    };
    const limit = new AbortController();
    const beganAt = Date.now();
    const stopOnRun = (): void => limit.abort();
    run.signal.addEventListener('abort', stopOnRun, { once: true });
    if (run.signal.aborted) stopOnRun();
    const over = setTimeout(stopOnRun, job.maxSeconds * 1000);
    let browser: SessionBrowser | undefined;
    let phase: Phase = 'open';
    let since = Date.now();
    /** Why the browser could not go on: while the job runs, about the page it is on, which need not be the job's address. */
    const stoppedOn = (err: unknown): BrowserStopped => {
      const at = phase === 'run' ? browser?.where(err) : undefined;
      return browserStopped(err, { phase, since: at?.since ?? since, address: at?.address ?? job.target.baseUrl, action: at?.action, keyType: deps.keyType, waiting: browser?.fence.waiting(), load: deps.load });
    };
    try {
      browser = await openSessionBrowser(job, {
        settings, env: { ...env, TMPDIR: dir }, secrets, signal: limit.signal, keyType: deps.keyType, load: deps.load, secretsFromHoike: deps.keyType === 'hosted',
        ...(deps.keyType === 'customer' && deps.savedSessions !== undefined ? { savedSessions: deps.savedSessions, reuseCheckMs: deps.reuseCheckMs } : {}),
        ...(loginService !== undefined ? { loginService, redactToo: (values: readonly string[]) => held?.redactToo(values) } : {}),
        ...(deps.createDriver !== undefined ? { createDriver: deps.createDriver } : {}), ...(deps.lookup !== undefined ? { lookup: deps.lookup } : {}),
        ...(deps.hostAccess !== undefined ? { hostAccess: deps.hostAccess } : {}),
        // The page's vitals and how long it loaded can be seen only by what was there before it.
        ...(job.capture === 'review' ? { initParts: measurementInitParts() } : {}),
      }, () => undefined);
      const { driver, writePolicy, fence } = browser;
      // A reach job opens the address itself: whether it opens is its result.
      // A page that never settles is not the end of a crawl, which says so of each page that doesn't.
      since = Date.now();
      if (job.kind !== 'reach') await driver.open(job.target.baseUrl).catch((err: unknown) => { if (job.kind !== 'crawl' || !(err instanceof PageUnsettledError)) throw err; });
      phase = 'run';
      since = Date.now();
      await runJob(job, {
        driver, heard, emit: (e) => send(e).catch((err: unknown) => { throw new NotSent(err); }), waiting: () => fence.waiting(), load: deps.load, stopped: (err) => { heard(err); return stoppedOn(err).message; }, runner: { version: deps.version, where: deps.keyType }, writePolicy,
        // A crawl that runs out of time keeps what it found: it stops by itself, and only a cancel cuts it short.
        ...(job.kind === 'crawl' ? { signal: run.signal, beganAt } : { signal: job.kind === 'reach' ? run.signal : limit.signal }), refused: (url) => fence.hasRefused(url), takeRefused: () => fence.takeRefused(),
        screenChecks: true,
        // With nowhere to send them, each step says so: a picture that is not there is never left unsaid.
        pictures: { keep: run.keepPicture ?? (async () => { throw new Error('this runner can’t send pictures'); }) },
      });
    } catch (err) {
      if (run.lost) return;
      heard(err);
      const [code, why] = err instanceof SignInFailed ? ['sign_in_failed', err.message] : err instanceof Unreachable ? ['app_unreachable', err.message]
        : err instanceof PreviewProtected ? ['preview_protected', err.message]
        : ['runner_error', (err instanceof BrowserStopped || err instanceof NotSent ? err
          : stoppedOn(err)).message];
      await send(failed(job, code!, why!)).catch(() => undefined);
    } finally {
      clearTimeout(over);
      run.signal.removeEventListener('abort', stopOnRun);
      await browser?.close().catch(() => undefined);
      const bad = deps.keyType === 'customer' && !run.lost && !run.signal.aborted && result !== undefined && result.status !== 'passed' && result.summary.cancelled !== true;
      const kept = bad ? keepFolder(dir) : undefined;
      if (!bad) rmSync(dir, { recursive: true, force: true });
      if (kept !== undefined) tidy();
      if (bad) {
        const where = kept !== undefined ? `; its temporary folder is kept until ${new Date(Date.now() + KEEP_MS).toISOString()}: ${kept}` : '';
        log?.(`job ${job.jobId}: ${result!.status === 'error' ? 'stopped' : 'failed'}${where}${[...errors].map((e) => `\n  ${errorInFull(e, held?.values() ?? {})}`).join('')}`);
      }
      release();
    }
  }
}
