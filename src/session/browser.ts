import { randomBytes } from 'node:crypto';
import type { WatchFront } from '../capture/index.js';
import type { RunnerKeyType } from '../contract/index.js';
import { jobSecrets, type Job, type JobOf } from '../contract/job.js';
import type { BrowserEnding } from '../contract/session.js';
import { addressVerdict, guardSpecOf, liveHosts, writePolicyOf, type ContractWriteMode, type RunnerSettings } from '../contract/safety.js';
import type { InboxWant } from '../control/step-schema.js';
import type { DeviceSpec } from '../control/types.js';
import { CannotCopyState } from '../core/browser-state.js';
import { NAMED_DEVICES } from '../control/devices.js';
import type { BrowserDriver, RequestGuardSpec } from '../core/driver.js';
import type { WritePolicy } from '../core/write-policy.js';
import { createAgentBrowserDriver } from '../medium/browser/agent-browser-driver.js';
import { assembleInitScript, builtinInitParts, type AssembledInitScript } from '../medium/browser/init-script.js';
import type { InitScriptContext, InitScriptPart } from '../medium/browser/init-script-part.js';
import { withSemanticSig } from '../medium/browser/semantic-sig.js';
import { withSettleOnNavigate } from '../medium/browser/settle.js';
import type { HostAccess } from '../net/host-forwarder.js';
import type { LookupAll } from '../net/public-address.js';
import { deviceClassOf } from '../review/contracts/device.js';
import { withOriginGuard } from '../screens/origin-guard.js';
import { pictureSecretsOf, secretsForJob, secretsOfLink, withNamedSecrets } from '../secrets/named-secrets.js';
import { keptPictures, whyNotKept } from '../secrets/pictures.js';
import { recipeHashOf, sessionKeyOf, stateForSites, type SavedSessions } from '../secrets/saved-sessions.js';
import { secretNamesOf } from '../secrets/step-secrets.js';
import { savedValuesOf, withoutSecrets, type SecretStore } from '../secrets/store.js';
import { secretsFoundIn } from '../contract/safety.js';
import { secretsNamed } from '../contract/sign-in.js';
import type { StepEngine } from '../steps/types.js';
import { startNetworkFence, type NetworkFence } from './network-fence.js';
import { NotHeld, browserStopped, watched, type Load, type Phase, type Where } from './stopped.js';
import { DidNotOpenError } from '../medium/browser/direct.js';
import { withScriptFence } from './script-fence.js';
import { sessionValuesIn, withoutSecretEntries } from './redact.js';
import { PreviewProtected, cannotOpenPreview, openProtectedPreview, sentence, withoutPicturesOf } from './preview-access.js';
import { callsOf } from '../contract/calls.js';
import { StoppedByBotCheck, botCheckOn } from './bot-check-stop.js';
import { failedPage, type FailedPage } from './failed-page.js';
import { SignInFailed, SignInStepStopped, appOriginsOf, leavePages, newSignInKey, signInSites, signInWithRecipe, signedInAlready, splitSignInSites } from './sign-in.js';
import { NotKept, OwnSessionExpired, SignInDidNotTake } from './own-session.js';
import { useOwnSession, type MadeByPerson, type OwnSession } from './own-session-browser.js';
import { Unreachable } from './page-status.js';
import { putSession, secretsOfLoginService, sessionFromLoginService, type LoginService } from './login-service.js';

/** A browser that hears no command for this long ends by itself: its runner is gone. Longer than any quiet wait of a job, and than a live session may stay quiet (15 minutes, or that and 5 more). */
export const quietLimitMs = (job: Job): number => Math.max(15 * 60_000, job.kind === 'session' ? job.work.idleSeconds * 1000 + 5 * 60_000 : 0);

/** How long a session from the login service has to show it is signed in. */
const LOGIN_SERVICE_CHECK_MS = 15_000;

// The browser of one job, a live session or any other, opened in the order Hoʻike's own browsers are: started with its init script on a blank page, the device, the sign-in,
// the blocked routes, the request guard, then a check that all of it is really there. A browser that cannot be held to its rules is not handed out.

export type SessionJob = JobOf<'session'>;

export type SessionDriverFactory = (session: string, opts: { env: NodeJS.ProcessEnv; initScript: AssembledInitScript; requestGuard: RequestGuardSpec; signInKey?: string }) => BrowserDriver;

export interface OpenBrowserDeps {
  settings: RunnerSettings;
  createDriver?: SessionDriverFactory | undefined;
  /** The secrets steps and sign-in recipes may name. Absent: none, and a job that signs in with a recipe is not opened. */
  secrets?: SecretStore | undefined;
  /**
   * The secrets came with the job from Hoʻike (its own runner), each with the sites an Admin confirmed for it. Absent: they are this computer's own. Either way a value is typed
   * only on its own sites.
   */
  secretsFromHoike?: boolean | undefined;
  /**
   * A customer's runner: the signed-in sessions it keeps (PW1). A job that signs in loads the saved one for its product, role and site, checks it with the recipe's `doneWhen`, and
   * signs in again only when that fails; a sign-in that worked is saved. Absent (Hoʻike's own runner, a live session that signs in by a recipe): it signs in every time. A session
   * that a person made is here and nowhere else.
   */
  savedSessions?: SavedSessions | undefined;
  /** For an `own_sign_in` job: what the window the person signed in with held. It is tried in this browser, and kept when it works. */
  madeByPerson?: MadeByPerson | undefined;
  /** This computer's log: why a session could not be kept. */
  log?: ((line: string) => void) | undefined;
  /** How long a reused session has to show it is signed in. A seam for tests. */
  reuseCheckMs?: number | undefined;
  /** The wait between two reads of a page that tells whether a person's own session works. A seam for tests. */
  pageReadMs?: number | undefined;
  /**
   * A customer's runner: how this computer gets this job's role a session from the login service, outside the browser (`login-service.ts`). Then nothing is typed: a saved
   * session is tried first, else one is asked for, once, and the recipe's `doneWhen` must hold. Absent: the recipe is typed.
   */
  loginService?: LoginService | undefined;
  /**
   * Told the values of a session from the login service, the one asked for and one restored for it, to be redacted for the rest of the job as secrets are (`jobSecretsOf`).
   */
  redactToo?: ((values: readonly string[]) => void) | undefined;
  /** Asks Hoʻike for what the mail to this job's test account holds. Throws, in words for a person, when there is none. Absent: a step or a sign-in that needs one is refused. */
  mail?: ((want: InboxWant) => Promise<string>) | undefined;
  /** Runs a sign-in recipe. Default: a new one. */
  engine?: StepEngine | undefined;
  /** In a container: how it reaches the apps of the computer it runs on (`net/host-forwarder.ts`). */
  hostAccess?: HostAccess | undefined;
  signal?: AbortSignal | undefined;
  /** More init-script parts: the measurement observers, for a session that will ask for `checks`. */
  initParts?: readonly InitScriptPart[] | undefined;
  env: NodeJS.ProcessEnv;
  lookup?: LookupAll | undefined;
  /** Whose runner this is, for the words of a browser that did not open. */
  keyType?: RunnerKeyType | undefined;
  /** How busy this computer is. A seam for tests. */
  load?: (() => Load) | undefined;
}

export interface SessionBrowser {
  /** What steps use: every fence is around it. */
  driver: BrowserDriver;
  fence: NetworkFence;
  allowedOrigins: string[];
  writePolicy: WritePolicy;
  /**
   * After the job, before `close`: saves its signed-in session again, as the browser holds it now, for the next job of its role. The browser has left the app then. Never throws. Does
   * nothing when no session is kept, or the browser is gone.
   */
  keepSession(): Promise<void>;
  close(): Promise<void>;
  /** Ends it whatever it is doing, and says how it ended. */
  kill(): Promise<BrowserEnding>;
  /** The browser went away and nobody here closed it. */
  lost(): boolean;
  /**
   * Says which tab is in front, and where the browser's own connection is, to film it (`capture/index.ts`). Apart from `driver`, because whoever has that address controls the
   * browser: only the job's executor asks. Absent: this browser can't be filmed.
   */
  watchFront?: WatchFront;
  /** Where the browser was when this error came, or is now: for the reason of a job that stops. */
  where(err?: unknown): Where;
}

/** This job's signed-in session (PW1), on the browser itself and in this computer's folder. */
interface SessionReuse {
  /** Loads the saved one. False: there is none to load. */
  restore(): Promise<boolean>;
  /** It no longer works: it goes from the folder and from the browser. */
  forget(): Promise<void>;
  /** Leaves the app and saves what the browser holds now: after a sign-in that worked, and after the job. */
  keep(): Promise<void>;
}

/** True when the job's own steps type a secret: they may have signed in as someone else, and that is not this role's session. */
const mayHaveChangedPerson = (job: Job): boolean => (job.kind === 'journey' || job.kind === 'sweep') && secretNamesOf(job.work.steps).length > 0;

/**
 * Undefined when there is nothing to keep a session with. Only the sites a password may be typed on are kept and loaded (`signInSites`); a state with a secret's value anywhere in it
 * is never kept. A failure to save or load costs a sign-in, never the job, and is said in this computer's log.
 */
function sessionReuse(job: Job, raw: BrowserDriver, secrets: SecretStore, service: LoginService | undefined, deps: Pick<OpenBrowserDeps, 'savedSessions' | 'redactToo' | 'log'>): SessionReuse | undefined {
  const { signIn } = job;
  const { savedSessions: sessions, redactToo } = deps;
  const key = sessionKeyOf(job);
  if (sessions === undefined || key === undefined || signIn.how !== 'recipe' || raw.saveState === undefined || raw.loadState === undefined || raw.clearState === undefined) return undefined;
  // A session from the login service is kept under its entry too: another entry gets a new one. Its cookies are the entry's site's only.
  const recipe = recipeHashOf(service === undefined ? signIn : { signIn, service });
  const sites = service === undefined ? signInSites(job, secrets) : [service.site];
  const names = [...new Set([...secretsNamed(signIn), ...(service !== undefined ? secretsOfLoginService(service) : [])])];
  /** It is in the folder, as far as this job knows. */
  let filed = false;
  let refused = false;
  const drop = (): void => { sessions.drop(key); filed = false; };
  return {
    async restore() {
      const state = sessions.read(key, recipe, sites);
      if (state === undefined) return false;
      // The login service's tokens are as secret in a session kept from an earlier job as in a fresh one.
      if (service !== undefined) redactToo?.(sessionValuesIn(state));
      filed = true;
      try {
        await raw.loadState!(state);
        return true;
      } catch {
        await this.forget();
        return false;
      }
    },
    async forget() {
      drop();
      await raw.clearState!(sites);
    },
    async keep() {
      // Deleted while the job ran (its password was set again, its role was retired, a person cleared them all): it stays deleted.
      if (refused || (filed && !sessions.has(key))) return;
      try {
        // Nothing of the app runs from here on, so it can't use up the token that is saved.
        await leavePages(raw);
        // An app that keeps a value in a cookie or in storage: that entry is never kept (`withoutSecretEntries`), and what is left is checked once more. The session's own
        // tokens are what is kept (in this user's own folder), so they are judged by the saved secrets alone: they stay redacted in everything the job sends.
        const saved = savedValuesOf(secrets.values());
        const state = withoutSecretEntries(stateForSites(await raw.saveState!(sites), sites), saved);
        if (secretsFoundIn(state, saved).length > 0 || (state.cookies.length === 0 && state.origins.length === 0)) { drop(); return; }
        sessions.write(key, { recipe, names }, state);
        filed = true;
      } catch (err) {
        drop();
        refused = err instanceof CannotCopyState;
        deps.log?.(refused
          ? `The sign-in of the role ${key.role} can’t be kept: ${(err as Error).message}. So this role signs in again on every job.`
          : `The sign-in of the role ${key.role} could not be saved this time, so its next job signs in again.`);
      }
    },
  };
}

function initContext(job: Job, mode: ContractWriteMode): InitScriptContext {
  const device: DeviceSpec = job.browser.device;
  const named = typeof device === 'string' ? (NAMED_DEVICES as Record<string, { width: number; mobile: boolean } | undefined>)[device] ?? { width: 390, mobile: true } : undefined;
  const width = named?.width ?? (device as Exclude<DeviceSpec, string>).width;
  const touch = named?.mobile ?? ((device as Exclude<DeviceSpec, string>).touch === true || (device as Exclude<DeviceSpec, string>).mobile === true);
  return { role: job.work.role, readOnly: mode === 'none', deviceClass: deviceClassOf(width, touch), origins: [...job.target.allowedOrigins] };
}

/**
 * `started` is told of the browser as soon as it exists, so that a close can end it while it is still opening. `mode` is the job's own write mode unless the caller, having asked
 * `writeModeVerdict`, says otherwise (direct use). A job that says `open` got here through `acceptJob`, with this runner's settings.
 */
export async function openSessionBrowser(job: Job, deps: OpenBrowserDeps, started: (b: Pick<SessionBrowser, 'kill'>) => void, mode: ContractWriteMode = job.safety.writes): Promise<SessionBrowser> {
  const { target, safety, signIn, browser } = job;
  const { rules } = safety;
  const refusedHosts = [...target.refusedHosts, ...deps.settings.refusedHosts];
  const allowedOrigins = [...new Set([...target.allowedOrigins, ...rules.identityOrigins])];
  /** The sites a sign-in goes to besides the target's. */
  const signInOrigins = signIn.how === 'visitor' ? [] : signIn.origins;
  // While a recipe signs in, its own sites may be sent anything, also one that the environment lists among its addresses: only a host of one of its apps, at any port, is held to the
  // app's rules. A listed one stays in `rules.origins`, so it is held to them too once the sign-in is over. A person's own session types nothing here, so it frees no listed address.
  const free = signInOrigins.filter((o) => !(signIn.how === 'recipe' ? rules.identityOrigins : allowedOrigins).includes(o));
  const { provider, app } = splitSignInSites(free, appOriginsOf(target));
  if (signIn.how === 'recipe' && deps.secrets === undefined) throw new SignInFailed('This runner has no named secrets, so it cannot sign in with a recipe.');
  const access = target.previewAccess;
  const locked = cannotOpenPreview(access, deps.secrets);
  if (locked !== undefined) throw new PreviewProtected(sentence(locked));
  const away = await deps.hostAccess?.unreachable(target.baseUrl);
  if (away !== undefined) throw new Unreachable(away);
  const upstream = deps.env['HOIKE_EGRESS_PROXY']?.trim();
  const fence = await startNetworkFence({
    origins: [...new Set([...allowedOrigins, ...signInOrigins])],
    refusedHosts,
    // Nobody watches a job, so a page that also calls a live site is stopped here. Direct use has a person, who was asked about the site.
    ...(safety.writes === 'open' ? { liveHosts: liveHosts(deps.settings) } : {}),
    ...(upstream !== undefined && upstream !== '' ? { upstream } : {}),
    ...(deps.lookup !== undefined ? { lookup: deps.lookup } : {}),
    ...(deps.hostAccess !== undefined ? { host: deps.hostAccess } : {}),
  });

  let raw: BrowserDriver | undefined;
  let reuse: SessionReuse | undefined;
  let own: OwnSession | undefined;
  const keepSession = async (): Promise<void> => {
    if (raw?.closedReason?.() !== undefined) return;
    // One a person made is left as it was before a job that may have signed in as someone else.
    if (own !== undefined && !mayHaveChangedPerson(job)) await own.keep();
    if (reuse === undefined) return;
    // The browser may hold someone else's session now, and the saved one's token may be used up.
    if (mayHaveChangedPerson(job)) deps.savedSessions?.drop(sessionKeyOf(job)!);
    else await reuse.keep();
  };
  let ours = false;
  const close = async (): Promise<void> => {
    ours = true;
    try { await raw?.close(); } finally { await fence.close(); }
  };
  const kill = async (): Promise<BrowserEnding> => {
    ours = true;
    try {
      if (raw?.forceClose !== undefined) return (await raw.forceClose('cancelled_by_close')).how;
      await raw?.close();
      return 'closed';
    } finally { await fence.close(); }
  };

  let phase: Phase = 'start';
  let since = Date.now();
  let address = target.baseUrl;
  /** What the page shows, through the secrets wall. Only of the kinds whose result has a place for it. */
  let look: (() => Promise<FailedPage | undefined>) | undefined;
  const now = (p: Phase): void => { phase = p; since = Date.now(); };
  try {
    const spec = guardSpecOf(rules, mode);
    const otherOrigins = signIn.how === 'recipe' ? splitSignInSites(spec.origins, appOriginsOf(target)).provider.filter((o) => !signIn.origins.includes(o)) : [];
    const signInCalls = signIn.how === 'recipe' ? callsOf('sign_in', signIn.calls ?? []) : [];
    const requestGuard: RequestGuardSpec = {
      ...spec, origins: [...new Set([...spec.origins, ...app])], ...(provider.length > 0 ? { signInOrigins: provider } : {}), ...(otherOrigins.length > 0 ? { otherOrigins } : {}), ...(signInCalls.length > 0 ? { signInCalls } : {}),
    };
    const signInKey = signIn.how === 'recipe' ? newSignInKey() : undefined;
    const initScript = assembleInitScript(builtinInitParts({ requestGuard, signInKey, extra: deps.initParts }), initContext(job, mode));
    const env = { AGENT_BROWSER_IDLE_TIMEOUT_MS: String(quietLimitMs(job)), ...withoutSecrets(deps.env), HOIKE_EGRESS_PROXY: fence.url, ...(browser.userAgent !== undefined ? { AGENT_BROWSER_USER_AGENT: browser.userAgent } : {}) };
    const make: SessionDriverFactory = deps.createDriver ?? ((name, o) => createAgentBrowserDriver(name, { ...o, load: deps.load, tellLoad: deps.keyType !== 'hosted' }));
    raw = make(`hks-${randomBytes(8).toString('hex')}`, { env, initScript, requestGuard, ...(signInKey !== undefined ? { signInKey } : {}) });
    // On Hoʻike's own runner, and in a live session on any, the values are for the sign-in alone: after it they only redact. Whoever sends a session's commands chooses the field,
    // sees the page, and can send it on, so to type a password for them is to tell it to them. A journey's own steps still type theirs on a customer's runner.
    let typingOpen = true;
    let signingIn = signIn.how === 'recipe';
    let here = [...allowedOrigins, ...(signIn.how === 'recipe' ? signIn.origins : [])];
    const { mail: ask } = deps;
    // From the moment it is here it is a secret like any other: nothing that is said or kept holds it.
    const mail = ask === undefined ? undefined : async (want: InboxWant): Promise<string> => { const value = await ask(want); deps.redactToo?.(want.want === 'code' ? [value] : secretsOfLink(value, want.path)); return value; };
    // A session from the login service or from a person needs the wall too, secrets or none: what it holds is taken out of everything the page says. So does a mail.
    const wall = deps.secrets !== undefined && (deps.secrets.names().length > 0 || deps.loginService !== undefined || signIn.how === 'own_session' || mail !== undefined) ? withNamedSecrets(raw, { mail, secrets: secretsForJob(deps.secrets, jobSecrets(job)), allowedOrigins: () => here, hosted: deps.secretsFromHoike === true, typing: () => typingOpen, signingIn: () => signingIn }) : raw;
    // With `access` the runner has a secret, so `wall` is the named-secrets one: a plain object, which can be spread.
    const d: BrowserDriver = access !== undefined ? { ...wall, ...withoutPicturesOf(raw, wall, deps.secrets!.get(access.secret)!.value) } : wall;
    started({ kill });
    if (job.kind === 'journey' || job.kind === 'sign_in_check') {
      const held = deps.secrets !== undefined ? pictureSecretsOf(signIn, secretsForJob(deps.secrets, jobSecrets(job))) : [];
      const shown: BrowserDriver = held.length > 0 ? { ...d, ...keptPictures(d, () => whyNotKept(raw!, held, 'a password or secret of this sign-in')) } : d;
      look = () => failedPage(shown, here);
    }

    // agent-browser reads the init script and the proxy when the browser STARTS, which is this first command.
    await d.open('about:blank');
    now('setup');
    // Desktop too: the browser's own window is shorter than the 1280x800 Hoʻike asks for, and the pictures kept for comparison are looked up by that size.
    if (d.setDevice === undefined) {
      if (browser.device !== 'Desktop') throw new NotHeld('this browser cannot emulate a device');
    } else await d.setDevice(browser.device);
    const blockRoutes = async (): Promise<void> => {
      if (rules.blockedRoutes.length > 0 && (await d.blockRoutes?.([...rules.blockedRoutes]))?.applied !== true) throw new NotHeld('the addresses that email people or cost money could not be blocked');
    };
    if (access !== undefined) {
      // Before the sign-in, which opens pages of the preview. The app itself opens here, so what it may never call is blocked first.
      await blockRoutes();
      now('open');
      address = access.origin;
      await openProtectedPreview(raw, access, deps.secrets!);
      address = target.baseUrl;
    }
    if (signInKey !== undefined) {
      now('sign_in');
      const own = deps.secretsFromHoike !== true;
      const service = own ? deps.loginService : undefined;
      reuse = own ? sessionReuse(job, raw, deps.secrets!, service, deps) : undefined;
      // A saved session is trusted only once the recipe's own check says it is signed in. Otherwise it is dropped, and the sign-in runs once, as with none.
      let reused = false;
      if (reuse !== undefined && await reuse.restore()) {
        reused = await signedInAlready(job, { driver: d, refusedHosts, engine: deps.engine, signal: deps.signal, doneMs: deps.reuseCheckMs });
        if (!reused) await reuse.forget();
      }
      if (!reused && service !== undefined) {
        // From the login service: asked once, put in, then checked as a saved one is. It never falls back to typing, so a refused password is one attempt, not two.
        await putSession(raw, await sessionFromLoginService(service, { secrets: deps.secrets!, redactToo: deps.redactToo, signal: deps.signal }));
        if (!await signedInAlready(job, { driver: d, refusedHosts, engine: deps.engine, signal: deps.signal, doneMs: deps.reuseCheckMs ?? LOGIN_SERVICE_CHECK_MS })) {
          throw new SignInFailed(`The login service gave the role ${signIn.role} a session, but the app does not show it signed in: what the sign-in's doneWhen looks for did not appear at ${target.baseUrl}. Check "put" in this computer's sign-in file: the cookie or storage key must be the one the app reads.`);
        }
      } else if (!reused) await signInWithRecipe(job, { driver: d, key: signInKey, refusedHosts, engine: deps.engine, signal: deps.signal, device: browser.device });
      if (!reused) await reuse?.keep();
      here = allowedOrigins;
      signingIn = false;
      if (deps.secretsFromHoike === true || job.kind === 'session') typingOpen = false;
    }
    if (signIn.how === 'own_session') {
      if (deps.savedSessions === undefined || deps.secrets === undefined) throw new OwnSessionExpired(signIn.role);
      // What stops here is a page of the app that doesn't open: nothing is typed.
      now('open');
      own = await useOwnSession(job, deps.madeByPerson, { driver: d, raw, sessions: deps.savedSessions, secrets: deps.secrets, redactToo: deps.redactToo, log: deps.log, signal: deps.signal, checkMs: deps.reuseCheckMs, readMs: deps.pageReadMs });
      if (job.kind === 'session') typingOpen = false;
    }
    now('setup');
    if (access === undefined) await blockRoutes();
    if ((await d.guardRequests?.(requestGuard))?.applied !== true) throw new NotHeld('the guard that stops writes could not be installed');
    if (d.verifyInitScript !== undefined && !(await d.verifyInitScript()).applied) throw new NotHeld('the guards did not run in the page');

    const refuse = (url: string): string | undefined => {
      const v = addressVerdict(url, { allowedOrigins, refusedHosts }, rules);
      return v.ok || v.rule === 'stay_on_allowed_origins' ? undefined : v.why; // the origin guard has its own words for an address outside
    };
    const watch = watched(d);
    const driver = withScriptFence(
      withOriginGuard(withSemanticSig(withSettleOnNavigate(watch.driver)), allowedOrigins, target.baseUrl, refuse,
        // Making a test account, a page's bot check is looked for once a step can't go on, not before each one: a check that lets the browser pass stops nothing (`bot-check-stop.ts`).
        { identityOrigins: job.making !== undefined ? [] : rules.identityOrigins }),
      { beforeProgram: () => fence.freeze() },
    );
    return { driver, fence, allowedOrigins, writePolicy: writePolicyOf(rules, mode), keepSession, close, kill, lost: () => !ours && d.closedReason?.() !== undefined, where: watch.where, ...(raw.watchFront !== undefined ? { watchFront: raw.watchFront.bind(raw) } : {}) };
  } catch (err) {
    const waiting = fence.waiting(); // before the proxy closes
    // Making a test account, someone can't sign in: whether a bot check is why is seen only while its page is still there.
    const botCheck = err instanceof SignInFailed ? await botCheckOn(raw, job, 'sign_in') : undefined;
    const [why, step] = err instanceof SignInStepStopped ? [err.cause, err.step] : [err, undefined];
    const calls = err instanceof SignInStepStopped ? err.calls : undefined;
    if (err instanceof SignInFailed && look !== undefined && deps.signal?.aborted !== true) { const page = await look(); if (page !== undefined) err.page = page; }
    const stopped = browserStopped(why, { phase, since, address, role: signIn.role, step, calls, keyType: deps.keyType, waiting, load: deps.load });
    await kill().catch(() => undefined);
    if (botCheck !== undefined) throw new StoppedByBotCheck(botCheck, err);
    if (err instanceof SignInFailed || err instanceof PreviewProtected || err instanceof Unreachable || err instanceof OwnSessionExpired || err instanceof SignInDidNotTake || err instanceof NotKept || err instanceof CannotCopyState) throw err;
    // The preview itself did not open: that is said of the app, not of the runner.
    if (err instanceof DidNotOpenError) throw new Unreachable(err.code !== undefined ? stopped.message : `The preview ${address} did not open.`, err);
    throw stopped;
  }
}
