import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BOT_CHECK_STOPPED, OWN_SESSION_EXPIRED, TEST_ACCOUNT_STORE, TEST_ACCOUNT_VALUES, acceptJob, jobSecrets, type AcceptContext, type FinishedEvent, type Job, type JobEvent, type JobOf, type RunnerKeyType } from '../contract/index.js';
import { DEFAULT_RUNNER_SETTINGS, sitesWritten, type RunnerSettings } from '../contract/safety.js';
import { CONTRACT_VERSION } from '../contract/version.js';
import { keepPicture, type PictureSink } from '../job/picture.js';
import { runJob } from '../job/run.js';
import { PageUnsettledError } from '../medium/browser/settle.js';
import type { Watch } from '../local/watch.js';
import type { HostAccess } from '../net/host-forwarder.js';
import { withSecretPathSegments } from '../replay/scrub.js';
import { measurementInitParts } from '../review/measure/init-parts.js';
import { turns } from '../core/turns.js';
import { sessionKeyOf, type SavedSessions } from '../secrets/saved-sessions.js';
import { inboxWantIn } from '../control/step-schema.js';
import { StoreRefused, ValuesMissing, madeAccountsOf, type AccountPlace, type MadeAccounts } from '../secrets/made-accounts.js';
import { jobSecretsOf, secretStoreOf, secretsAt, type JobSecrets, type SecretStore } from '../secrets/store.js';
import { allProducts, configDirOf } from '../setup/files.js';
import { findChrome, thisMachine } from '../start/preflight.js';
import { OwnSessionExpired } from '../session/own-session.js';
import { OwnWindowFailed, signInYourself } from '../session/own-window.js';
import { Unreachable } from '../session/page-status.js';
import { StoppedByBotCheck, botCheckOn } from '../session/bot-check-stop.js';
import { openSessionBrowser, type SessionBrowser, type SessionDriverFactory } from '../session/browser.js';
import { PreviewProtected, cannotOpenPreview, sentence } from '../session/preview-access.js';
import { redactSecrets } from '../session/redact.js';
import { SessionService, type SessionEnd } from '../session/service.js';
import { BrowserStopped, NotSent, browserStopped, loadNow, type Load, type Phase } from '../session/stopped.js';
import type { FailedPage } from '../session/failed-page.js';
import { SignInFailed, cannotSignIn } from '../session/sign-in.js';
import { secretsForJob } from '../secrets/named-secrets.js';
import { LoginServicesError, cannotUseLoginService, loadLoginServices, loginServiceFor, type LoginService, type LoginServices } from '../session/login-service.js';
import { cannotTypeStepSecrets, secretNamesOf } from '../secrets/step-secrets.js';
import { runOwnSignInJob, type OwnSignInDeps, type OwnWindow } from './own-sign-in.js';
import type { JobExecutor, JobRun } from './serve.js';
import { serveSession, sessionEnds } from './session.js';
import { startFilm, type Film, type FilmDeps } from './film.js';
import { startLive } from './live.js';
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
  /** The run's film. Seams for tests: what films the browser, and how long the upload may take. */
  film?: Pick<FilmDeps, 'start' | 'endMs'>;
  /** The page of `start --watch`: a customer's runner only. */
  watch?: Pick<Watch, 'run'> | undefined;
  /** This runner's own settings: which sites are live, which hosts are production. */
  settings?: RunnerSettings;
  /** The secrets a sign-in recipe or a step may name. A customer's runner only. */
  secrets?: SecretStore;
  /** The values of test accounts that journeys make here. Default: this computer's own (`env`). A customer's runner only. */
  accounts?: MadeAccounts;
  /** Where a customer's runner keeps signed-in sessions, to sign in once per role and site (PW1). Hoʻike's own runner keeps none. */
  savedSessions?: SavedSessions;
  /** How long a reused session has to show it is signed in. A seam for tests. */
  reuseCheckMs?: number;
  /** The wait between two reads of a page that tells whether a person's own session works, the window a person signs in with, and the Chrome it is. Seams for tests. */
  pageReadMs?: number;
  ownWindow?: OwnWindow;
  chrome?: OwnSignInDeps['chrome'];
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

/** A run filmed only to be watched on this computer keeps no recording: a file that may hold nothing. */
const WATCH_ONLY = { fps: 5, maxBytes: 0 };

const NO_USAGE: FinishedEvent['usage'] = { browserSeconds: 0, bytesCaptured: 0, bytesUploaded: 0, picturesTaken: 0, picturesKept: 0, bytesRecorded: 0 };

const stepsOf = (job: Job): number => (job.kind === 'journey' || job.kind === 'sweep' ? job.work.steps.length : 0);

/** The error result of a job that was not run, or stopped: `error` is its code, `reason` the words for whoever reads the run. */
export const jobFailed = (job: Job, error: string, reason: string): FinishedEvent => failed(job, error, reason);

function failed(job: Job, error: string, reason: string): FinishedEvent {
  const steps = stepsOf(job);
  return { contract: CONTRACT_VERSION, jobId: job.jobId, type: 'finished', at: Date.now(), status: 'error', summary: { steps, error, reason }, usage: NO_USAGE };
}

/** The result of a job whose sign-in failed, with the page it failed on. Its picture is sent first, as a step's is. */
async function withSignInPage(e: FinishedEvent, { taken, ...page }: FailedPage, pictures: PictureSink): Promise<FinishedEvent> {
  const usage = { ...e.usage };
  if ('error' in taken) return { ...e, signInPage: { ...page, picture: { kept: 'none', reason: taken.error } } };
  usage.picturesTaken++;
  usage.bytesCaptured += taken.image.bytes.byteLength;
  return { ...e, signInPage: { ...page, picture: await keepPicture(pictures, 0, taken, usage) }, usage };
}

const usesMail = ({ signIn, work }: Job): boolean => [...(signIn.how === 'recipe' ? signIn.steps : []), ...('steps' in work ? work.steps : [])].some((s) => inboxWantIn(s.event) !== undefined);

export function makeExecutor(deps: ExecutorDeps): JobExecutor {
  const env = deps.env ?? process.env;
  const settings = deps.settings ?? DEFAULT_RUNNER_SETTINGS;
  const ownSecrets = deps.keyType === 'customer' ? deps.secrets : undefined;
  const accounts = deps.accounts ?? madeAccountsOf({ env });
  const ends = sessionEnds();
  const productNames = (id: string): string[] => productNamesOf(id, deps.products ?? (() => setUpProducts(env)));
  /** A product as a person's command line names it: its key when this computer was set up for it, else its id. */
  const productNamed = (id: string): string => productNames(id).at(-1)!;
  const here = (): Here => ({ load: (deps.load ?? loadNow)(), logFile: log !== undefined ? deps.logFile : undefined });
  const log = deps.keyType === 'customer' ? deps.log : undefined;
  const tidy = deps.keyType === 'customer' ? keepTidy() : () => undefined;
  /** One writing journey at a time per site. Hoʻike already holds the second one back; this is the runner's own wall, for a job that comes anyway. */
  const siteTurn = turns();
  /** Where signed-in sessions are kept. Hoʻike's own runner keeps none, whatever it was given. */
  const savedSessions = deps.keyType === 'customer' ? deps.savedSessions : undefined;
  const sessions = deps.sessions?.(ends.onEnd) ?? new SessionService({
    keyType: deps.keyType, env, settings, secrets: ownSecrets, savedSessions, productNamed, onEnd: ends.onEnd, pageReadMs: deps.pageReadMs, reuseCheckMs: deps.reuseCheckMs,
    ...(deps.keyType === 'customer' ? {
      stopped: (jobId: string, err: unknown, values: Readonly<Record<string, string>>, message: string): string => {
        log?.(`job ${jobId}: its session's browser failed: ${errorInFull(err, values)}`);
        return saidHere(message, here());
      },
    } : {}),
    ...(deps.createDriver !== undefined ? { createDriver: deps.createDriver } : {}), ...(deps.lookup !== undefined ? { lookup: deps.lookup } : {}),
    ...(deps.hostAccess !== undefined ? { hostAccess: deps.hostAccess } : {}), ...(deps.maxSessions !== undefined ? { maxSessions: deps.maxSessions } : {}),
  });
  /**
   * Waits for what this job may not share: the sites it writes on, then its role's saved session. Always in that order, so two jobs can't each wait for the other. Answers what gives
   * them back; undefined when the wait was given up.
   */
  async function jobTurn(job: Job, signal: AbortSignal): Promise<(() => void) | { problem: string } | undefined> {
    const site = job.safety.writes === 'open' ? await siteTurn(sitesWritten([...job.target.allowedOrigins, ...job.safety.rules.identityOrigins]), signal) : () => undefined;
    const key = sessionKeyOf(job);
    if (site === undefined || savedSessions === undefined || key === undefined) return site;
    try {
      const session = await savedSessions.hold(key, signal);
      if (session !== undefined) return () => { session(); site(); };
    } catch {
      site();
      return { problem: `The folder where this runner keeps its sign-ins can’t be written: ${savedSessions.dir}. Make it a folder of the user the runner runs as.` };
    }
    site();
    return undefined;
  }

  /** The window a person signs in with, then a headless browser of the job's own that tries what they made. Its folder never outlives the job: a session was in it. */
  async function signInByPerson(job: JobOf<'own_sign_in'>, run: Pick<JobRun, 'emit' | 'mayKeep' | 'otherWindow' | 'signal' | 'lost'>, held: JobSecrets | undefined): Promise<void> {
    const dir = mkdtempSync(join(tmpdir(), 'hoike-job-'));
    let release: (() => void) | undefined;
    let since = Date.now();
    const write = (line: string): void => log?.(redactSecrets(`job ${job.jobId}: ${line}`, held?.values() ?? {}));
    try {
      await runOwnSignInJob(job, run, {
        version: deps.version, where: deps.keyType, env, window: deps.ownWindow ?? signInYourself, chrome: deps.chrome ?? (() => findChrome(thisMachine(env))),
        noScreen: deps.hostAccess !== undefined ? 'This runner runs in a container, where no window can be opened. Run the runner on your own computer to sign in yourself.'
          : savedSessions === undefined ? 'This runner has nowhere to keep a sign-in, so nobody can sign in here.' : undefined,
        tryIt: async (ready, made) => {
          const turn = await jobTurn(ready, run.signal);
          if (typeof turn !== 'function') throw new OwnWindowFailed(turn?.problem ?? 'The sign-in was stopped, and nothing was kept.');
          release = turn;
          since = Date.now();
          return openSessionBrowser(ready, {
            settings, env: { ...env, TMPDIR: dir }, secrets: held, savedSessions, madeByPerson: made, signal: run.signal, keyType: deps.keyType, load: deps.load, pageReadMs: deps.pageReadMs, log: write,
            redactToo: (values) => held?.redactToo(values),
            ...(deps.createDriver !== undefined ? { createDriver: deps.createDriver } : {}), ...(deps.lookup !== undefined ? { lookup: deps.lookup } : {}),
          }, () => undefined);
        },
        heard: (err) => write(errorInFull(err, held?.values() ?? {})),
        stopped: (err) => (err instanceof BrowserStopped ? err : browserStopped(err, { phase: 'open', since, address: job.target.baseUrl, keyType: deps.keyType, load: deps.load })).message,
      });
    } finally {
      release?.();
      rmSync(dir, { recursive: true, force: true });
    }
  }

  // Whatever a job says of an address leaves out the segments its environment calls secret.
  return (claimed, run) => withSecretPathSegments(claimed.target.secretPathSegments, () => execute(claimed, run));

  async function execute(claimed: Job, run: JobRun): Promise<void> {
    // A session a person made has tokens to take out of everything, whether or not this computer has secrets.
    // So has a mail that one of its steps, or its sign-in, uses.
    const mail = usesMail(claimed) ? run.mail : undefined;
    const nothing = claimed.signIn.how === 'own_session' || mail !== undefined ? secretStoreOf({}) : undefined;
    const given = (deps.keyType === 'customer' ? ownSecrets : run.secrets) ?? nothing;
    // This job's own: every saved value, and the values of a session from the login service once it has one.
    const held = given !== undefined ? jobSecretsOf(given) : undefined;
    // The last wall: nothing with a secret's value in it leaves this computer. The browser's own wall took it out of everything the page said already.
    const emit = (e: JobEvent): Promise<void> => run.emit(held === undefined ? e : redactSecrets(e, held.values()));
    // A session's answers are cleaned by the service; what is said of the session itself goes through `emit`.
    if (claimed.kind === 'session') return serveSession(claimed, { emit, exchange: run.exchange, ...(run.mail !== undefined ? { mail: run.mail } : {}), signal: run.signal, get lost() { return run.lost; } }, { sessions, ends, version: deps.version, where: deps.keyType });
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
    const { making } = job;
    const account: AccountPlace | undefined = making !== undefined ? { making, product: job.target.product.id, environment: job.target.environment } : undefined;
    if (account !== undefined) {
      // Before anyone signs up the new account's values are kept, and with that it is known that they can be. A later stage goes on only with them.
      try {
        if (account.making.stage === 'sign_up') await accounts.begin(account); else accounts.find(account);
      } catch (err) {
        if (!(err instanceof StoreRefused || err instanceof ValuesMissing)) throw err;
        await emit(failed(job, err instanceof ValuesMissing ? TEST_ACCOUNT_VALUES : TEST_ACCOUNT_STORE, err.message));
        return;
      }
    }
    /** Shown to work only by signing in afresh: no session kept from before, and none that this computer gets another way. */
    const provesAccount = making?.stage === 'check';
    // A customer's secret saved for other products or another environment is, for this job, one that is not saved: the same words, the same code, before any browser opens.
    const secrets = held !== undefined && deps.keyType === 'customer' ? secretsAt(held, { product: job.target.product.id, environment: job.target.environment.id, accepted: job.target.accepted, ...(making !== undefined ? { making: { id: making.id, names: [making.email.secret, making.password.secret] } } : {}) }) : held;
    // A customer's runner may get this role's session from the login service instead of typing the recipe (`session/login-service.ts`). Its file is read for each job.
    let loginService: LoginService | undefined;
    if (deps.keyType === 'customer' && job.signIn.how === 'recipe' && !provesAccount) {
      try {
        loginService = loginServiceFor(job, deps.loginServices !== undefined ? deps.loginServices() : loadLoginServices(env), productNames(job.target.product.id));
      } catch (err) {
        await emit(failed(job, 'cannot_sign_in', err instanceof LoginServicesError ? err.message : 'This computer’s sign-in file could not be read.'));
        return;
      }
    }
    if (job.kind === 'own_sign_in') return signInByPerson(job, { emit, ...(run.mayKeep !== undefined ? { mayKeep: run.mayKeep } : {}), ...(run.otherWindow !== undefined ? { otherWindow: run.otherWindow } : {}), signal: run.signal, get lost() { return run.lost; } }, held);
    // A protected preview is opened with a secret of this computer's own. Without it nothing here could pass, and nothing would be the app's fault.
    const locked = cannotOpenPreview(job.target.previewAccess, secrets);
    if (locked !== undefined) {
      await emit(failed(job, 'preview_protected', sentence(locked)));
      return;
    }
    // The login service's secrets are named by this computer's own sign-in file, not by the job. A recipe sees only the secrets the job lists; every value still redacts what is sent (`emit`).
    const unable = loginService !== undefined ? cannotUseLoginService(loginService, secrets) : cannotSignIn(job, deps.keyType, secrets !== undefined ? secretsForJob(secrets, jobSecrets(job)) : undefined, { product: productNamed(job.target.product.id), readsMail: mail !== undefined });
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

    const release = await jobTurn(job, run.signal);
    if (typeof release !== 'function') {
      if (!run.lost) await emit(release !== undefined ? failed(job, 'runner_error', release.problem) : { ...failed(job, '', ''), summary: { steps: stepsOf(job), cancelled: true, cancelledAt: 0, failed: false, failedSteps: [] } });
      return;
    }

    // A fresh browser and a fresh temporary folder for this job, and nothing of it left behind when it passes. A customer's runner keeps the folder of one that didn't for a day.
    const dir = mkdtempSync(join(tmpdir(), 'hoike-job-'));
    /** The errors that say why this job did not pass, and its result as it was sent. */
    const errors = new Set<unknown>();
    const heard = (err: unknown): void => { if (!run.signal.aborted) errors.add(err); };
    let result: FinishedEvent | undefined;
    /** What the first step that failed in a making found: a bot check, in words, or none. */
    let atFailure: { botCheck: string | undefined } | undefined;
    const send = async (sent: JobEvent): Promise<void> => {
      // Looked for only where a stage of a making can't go on, on the page where it stopped: a check that lets the browser pass is on many pages.
      if (making !== undefined && sent.type === 'step' && sent.status === 'fail') atFailure ??= { botCheck: await botCheckOn(browser?.driver, job, 'steps') };
      if (sent.type !== 'finished') return emit(sent);
      const e = await filmed(await accountTaken(sent));
      result = e;
      return emit(deps.keyType === 'customer' && (errors.size > 0 || e.status === 'error') ? resultHere(e, { load: here().load, logFile: errors.size > 0 ? here().logFile : undefined }) : e);
    };
    /** The film of a journey whose job asks for one, once its browser is open. */
    const filming = job.kind === 'journey' ? job.recording : undefined;
    let film: Film | undefined;
    // From before the browser opens: whoever watches is told that the run is signing in.
    const live = filming !== undefined && run.live !== undefined ? startLive(run.live, { frameBytes: filming.frameBytes, state: job.signIn.how !== 'visitor' ? 'sign_in' : undefined }) : undefined;
    const secretsNow = (): string[] => Object.values(held?.values() ?? {});
    const watched = job.kind === 'journey' && deps.keyType === 'customer'
      ? deps.watch?.run({ name: redactSecrets(job.work.name, held?.values() ?? {}), steps: job.work.steps.length, state: job.signIn.how !== 'visitor' ? 'sign_in' : undefined }) : undefined;
    /** How it is filmed: as the job asks, else for the page on this computer alone. */
    const shooting = filming ?? (watched !== undefined ? WATCH_ONLY : undefined);
    /** The film ends with the run's last step: it is sent before the run's result, which it changes in nothing but how much was sent. */
    const filmed = async (e: FinishedEvent): Promise<FinishedEvent> => {
      if (filming === undefined || run.lost) return e;
      const { recording, bytes } = film === undefined ? { recording: { kept: false as const, reason: 'not_started' as const }, bytes: 0 } : await film.finish();
      // The result goes whether or not Hoʻike could take this (`serve.ts` logs it). A lease that is lost is found as the result is sent.
      await emit({ contract: CONTRACT_VERSION, jobId: job.jobId, type: 'recording', at: Date.now(), recording }).catch(() => undefined);
      return { ...e, usage: { ...e.usage, bytesRecorded: bytes } };
    };
    /** The end of a making's stage: an account that has signed in is the role's from here on, before Hoʻike hears that it is. */
    const accountTaken = async (e: FinishedEvent): Promise<FinishedEvent> => {
      if (account === undefined) return e;
      if (e.status === 'failed' && atFailure?.botCheck !== undefined) return { ...e, summary: { ...e.summary, error: BOT_CHECK_STOPPED, reason: atFailure.botCheck } };
      if (e.status !== 'passed' || !provesAccount) return e;
      try {
        await accounts.use(account);
      } catch (err) {
        if (!(err instanceof StoreRefused || err instanceof ValuesMissing)) throw err;
        errors.add(err);
        return { ...e, status: 'error', summary: { ...e.summary, error: err instanceof ValuesMissing ? TEST_ACCOUNT_VALUES : TEST_ACCOUNT_STORE, reason: err.message } };
      }
      // Any of them was made with the values that were just replaced.
      savedSessions?.dropNaming([account.making.email.secret, account.making.password.secret]);
      return e;
    };
    const limit = new AbortController();
    const beganAt = Date.now();
    const stopOnRun = (): void => limit.abort();
    run.signal.addEventListener('abort', stopOnRun, { once: true });
    if (run.signal.aborted) stopOnRun();
    const over = setTimeout(stopOnRun, job.maxSeconds * 1000);
    /** With nowhere to send them, each step says so: a picture that is not there is never left unsaid. */
    const keepPictures: PictureSink = { keep: run.keepPicture ?? (async () => { throw new Error('this runner can’t send pictures'); }) };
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
        ...(mail !== undefined ? { mail: (want) => mail(want, limit.signal) } : {}),
        ...(savedSessions !== undefined && !provesAccount ? { savedSessions, reuseCheckMs: deps.reuseCheckMs, log: (line: string) => log?.(redactSecrets(`job ${job.jobId}: ${line}`, held?.values() ?? {})) } : {}),
        redactToo: (values: readonly string[]) => { held?.redactToo(values); film?.secretsChanged(); }, pageReadMs: deps.pageReadMs,
        ...(loginService !== undefined ? { loginService } : {}),
        ...(deps.createDriver !== undefined ? { createDriver: deps.createDriver } : {}), ...(deps.lookup !== undefined ? { lookup: deps.lookup } : {}),
        ...(deps.hostAccess !== undefined ? { hostAccess: deps.hostAccess } : {}),
        // The page's vitals and how long it loaded can be seen only by what was there before it.
        ...(job.capture === 'review' ? { initParts: measurementInitParts() } : {}),
      }, () => undefined);
      const { driver, writePolicy, fence } = browser;
      if (shooting !== undefined && job.kind === 'journey') film = await startFilm(job, shooting, { watchFront: browser.watchFront, secrets: secretsNow, dir, run, live, watch: watched, ...(filming !== undefined ? { log: (line: string) => log?.(redactSecrets(`job ${job.jobId}: ${line}`, held?.values() ?? {})) } : {}), ...deps.film });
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
        pictures: keepPictures,
        ...(film !== undefined ? { stepAt: film.stepAt } : {}),
      });
    } catch (err) {
      if (run.lost) return;
      heard(err);
      const [code, why] = err instanceof StoppedByBotCheck ? [BOT_CHECK_STOPPED, err.message] : err instanceof SignInFailed ? ['sign_in_failed', err.message] : err instanceof Unreachable ? ['app_unreachable', err.message]
        : err instanceof PreviewProtected ? ['preview_protected', err.message]
        : err instanceof OwnSessionExpired ? [OWN_SESSION_EXPIRED, err.message]
        : ['runner_error', (err instanceof BrowserStopped || err instanceof NotSent ? err
          : stoppedOn(err)).message];
      const end = failed(job, code!, why!);
      await send(err instanceof SignInFailed && err.page !== undefined ? await withSignInPage(end, err.page, keepPictures) : end).catch(() => undefined);
    } finally {
      clearTimeout(over);
      run.signal.removeEventListener('abort', stopOnRun);
      live?.stop();
      watched?.end();
      // Before anything of the app is opened again.
      await film?.discard();
      await browser?.keepSession();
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
