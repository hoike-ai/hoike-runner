import { randomBytes } from 'node:crypto';
import type { RunnerKeyType } from '../contract/index.js';
import { jobSecrets, type Job, type JobOf } from '../contract/job.js';
import type { BrowserEnding } from '../contract/session.js';
import { addressVerdict, guardSpecOf, liveHosts, writePolicyOf, type ContractWriteMode, type RunnerSettings } from '../contract/safety.js';
import type { DeviceSpec } from '../control/types.js';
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
import { secretsForJob, withNamedSecrets } from '../secrets/named-secrets.js';
import { recipeHashOf, stateForSites, type SavedSessions, type SessionKey } from '../secrets/saved-sessions.js';
import { savedValuesOf, withoutSecrets, type SecretStore } from '../secrets/store.js';
import { originOf } from '../contract/parts.js';
import { secretsFoundIn } from '../contract/safety.js';
import { secretsNamed } from '../contract/sign-in.js';
import { readFileSync } from 'node:fs';
import { writePrivateFile } from '../setup/files.js';
import type { StepEngine } from '../steps/types.js';
import { startNetworkFence, type NetworkFence } from './network-fence.js';
import { NotHeld, browserStopped, watched, type Load, type Phase, type Where } from './stopped.js';
import { DidNotOpenError } from '../medium/browser/direct.js';
import { withScriptFence } from './script-fence.js';
import { withoutSecretEntries } from './redact.js';
import { PreviewProtected, cannotOpenPreview, openProtectedPreview, sentence, withoutPicturesOf } from './preview-access.js';
import { callsOf } from '../contract/calls.js';
import { SignInFailed, SignInStepStopped, newSignInKey, signInSites, signInWithRecipe, signedInAlready, splitSignInSites } from './sign-in.js';
import { putSession, secretsOfLoginService, sessionFromLoginService, type LoginService } from './login-service.js';

/** A browser that hears no command for this long ends by itself: its runner is gone. Longer than any quiet wait of a job, and than a live session may stay quiet (15 minutes, or that and 5 more). */
export const quietLimitMs = (job: Job): number => Math.max(15 * 60_000, job.kind === 'session' ? job.work.idleSeconds * 1000 + 5 * 60_000 : 0);

/** How long a session from the login service has to show it is signed in. */
const LOGIN_SERVICE_CHECK_MS = 15_000;

// The browser of one job, a live session or any other, opened in the order Hoʻike's own browsers are: started with its init script on a blank page, the device, the sign-in,
// the blocked routes, the request guard, then a check that all of it is really there. A browser that cannot be held to its rules is not handed out.

export type SessionJob = JobOf<'session'>;

export type SessionDriverFactory = (session: string, opts: { env: NodeJS.ProcessEnv; initScript: AssembledInitScript; requestGuard: RequestGuardSpec }) => BrowserDriver;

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
   * signs in again only when that fails; a sign-in that worked is saved. Absent (Hoʻike's own runner, a live session): it signs in every time.
   */
  savedSessions?: SavedSessions | undefined;
  /** How long a reused session has to show it is signed in. A seam for tests. */
  reuseCheckMs?: number | undefined;
  /**
   * A customer's runner: how this computer gets this job's role a session from the login service, outside the browser (`login-service.ts`). Then nothing is typed: a saved
   * session is tried first, else one is asked for, once, and the recipe's `doneWhen` must hold. Absent: the recipe is typed.
   */
  loginService?: LoginService | undefined;
  /**
   * Told the values of a session from the login service, the one asked for and one restored for it, to be redacted for the rest of the job as secrets are (`jobSecretsOf`).
   */
  redactToo?: ((values: readonly string[]) => void) | undefined;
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
  close(): Promise<void>;
  /** Ends it whatever it is doing, and says how it ended. */
  kill(): Promise<BrowserEnding>;
  /** The browser went away and nobody here closed it. */
  lost(): boolean;
  /** Where the browser was when this error came, or is now: for the reason of a job that stops. */
  where(err?: unknown): Where;
}

/**
 * Saving and loading this job's signed-in session (PW1), on the browser itself. Undefined when there is nothing to do it with. Only the sites a password may be typed on are kept
 * and loaded (`signInSites`); a state with a secret's value anywhere in it is never kept. A failure to save or load costs a sign-in, never the job.
 */
function sessionReuse(job: Job, raw: BrowserDriver, sessions: SavedSessions | undefined, secrets: SecretStore, service: LoginService | undefined, redactToo: ((values: readonly string[]) => void) | undefined): { restore(): Promise<boolean>; forget(): Promise<void>; keep(): Promise<void> } | undefined {
  const { signIn, target } = job;
  if (sessions === undefined || signIn.how !== 'recipe' || raw.saveState === undefined || raw.loadState === undefined) return undefined;
  const site = originOf(target.baseUrl);
  if (site === undefined) return undefined;
  const key: SessionKey = { product: target.product.id, role: signIn.role, site };
  // A session from the login service is kept under its entry too: another entry gets a new one. Its cookies are the entry's site's only.
  const recipe = recipeHashOf(service === undefined ? signIn : { signIn, service });
  const sites = service === undefined ? signInSites(job, secrets) : [service.site];
  const names = [...new Set([...secretsNamed(signIn), ...(service !== undefined ? secretsOfLoginService(service) : [])])];
  return {
    async restore() {
      const state = sessions.read(key, recipe, sites);
      if (state === undefined) return false;
      // The login service's tokens are as secret in a session kept from an earlier job as in a fresh one.
      if (service !== undefined) redactToo?.([...state.cookies.map((c) => c.value), ...state.origins.flatMap((o) => o.localStorage.map((i) => i.value))]);
      try {
        await sessions.withScratch(async (path) => {
          writePrivateFile(path, JSON.stringify(state));
          await raw.loadState!(path);
        });
        return true;
      } catch {
        sessions.drop(key);
        return false;
      }
    },
    async forget() {
      sessions.drop(key);
      await raw.clearCookies?.().catch(() => undefined);
    },
    async keep() {
      try {
        await sessions.withScratch(async (path) => {
          await raw.saveState!(path);
          // An app that keeps a value in a cookie or in storage: that entry is never kept (`withoutSecretEntries`), and what is left is checked once more. The session's own
          // tokens are what is kept (in this user's own folder), so they are judged by the saved secrets alone: they stay redacted in everything the job sends.
          const saved = savedValuesOf(secrets.values());
          const state = withoutSecretEntries(stateForSites(JSON.parse(readFileSync(path, 'utf8')) as unknown, sites), saved);
          if (secretsFoundIn(state, saved).length > 0 || (state.cookies.length === 0 && state.origins.length === 0)) { sessions.drop(key); return; }
          sessions.write(key, { recipe, names }, state);
        });
      } catch {
        sessions.drop(key);
      }
    },
  };
}

/** The app does not answer from here. The message says what to do about it. */
export class Unreachable extends Error {
  constructor(message: string, cause?: unknown) { super(message, { cause }); this.name = 'Unreachable'; }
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
  if (signIn.how === 'recipe' && deps.secrets === undefined) throw new SignInFailed('This runner has no named secrets, so it cannot sign in with a recipe.');
  const access = target.previewAccess;
  const locked = cannotOpenPreview(access, deps.secrets);
  if (locked !== undefined) throw new PreviewProtected(sentence(locked));
  const away = await deps.hostAccess?.unreachable(target.baseUrl);
  if (away !== undefined) throw new Unreachable(away);
  const upstream = deps.env['HOIKE_EGRESS_PROXY']?.trim();
  const fence = await startNetworkFence({
    origins: [...new Set([...allowedOrigins, ...(signIn.how === 'recipe' ? signIn.origins : [])])],
    refusedHosts,
    // Nobody watches a job, so a page that also calls a live site is stopped here. Direct use has a person, who was asked about the site.
    ...(safety.writes === 'open' ? { liveHosts: liveHosts(deps.settings) } : {}),
    ...(upstream !== undefined && upstream !== '' ? { upstream } : {}),
    ...(deps.lookup !== undefined ? { lookup: deps.lookup } : {}),
    ...(deps.hostAccess !== undefined ? { host: deps.hostAccess } : {}),
  });

  let raw: BrowserDriver | undefined;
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
  const now = (p: Phase): void => { phase = p; since = Date.now(); };
  try {
    // The recipe's sign-in sites may be sent anything. One on the app's own host, at another port, is the app and is held to its rules.
    const { provider, app } = splitSignInSites(signIn.how === 'recipe' ? signIn.origins.filter((o) => !allowedOrigins.includes(o)) : [], target.allowedOrigins);
    const spec = guardSpecOf(rules, mode);
    const signInCalls = signIn.how === 'recipe' ? callsOf('sign_in', signIn.calls ?? []) : [];
    const requestGuard: RequestGuardSpec = {
      ...spec, origins: [...new Set([...spec.origins, ...app])], ...(provider.length > 0 ? { signInOrigins: provider } : {}), ...(signInCalls.length > 0 ? { signInCalls } : {}),
    };
    const signInKey = signIn.how === 'recipe' ? newSignInKey() : undefined;
    const initScript = assembleInitScript(builtinInitParts({ requestGuard, signInKey, extra: deps.initParts }), initContext(job, mode));
    const env = { AGENT_BROWSER_IDLE_TIMEOUT_MS: String(quietLimitMs(job)), ...withoutSecrets(deps.env), HOIKE_EGRESS_PROXY: fence.url, ...(browser.userAgent !== undefined ? { AGENT_BROWSER_USER_AGENT: browser.userAgent } : {}) };
    const make: SessionDriverFactory = deps.createDriver ?? ((name, o) => createAgentBrowserDriver(name, { env: o.env, initScript: o.initScript, requestGuard: o.requestGuard, load: deps.load, tellLoad: deps.keyType !== 'hosted' }));
    raw = make(`hks-${randomBytes(8).toString('hex')}`, { env, initScript, requestGuard });
    // On Hoʻike's own runner, and in a live session on any, the values are for the sign-in alone: after it they only redact. Whoever sends a session's commands chooses the field,
    // sees the page, and can send it on, so to type a password for them is to tell it to them. A journey's own steps still type theirs on a customer's runner.
    let typingOpen = true;
    let signingIn = signIn.how === 'recipe';
    let here = [...allowedOrigins, ...(signIn.how === 'recipe' ? signIn.origins : [])];
    // A session from the login service needs the wall too, secrets or none: what it holds is taken out of everything the page says.
    const wall = deps.secrets !== undefined && (deps.secrets.names().length > 0 || deps.loginService !== undefined) ? withNamedSecrets(raw, { secrets: secretsForJob(deps.secrets, jobSecrets(job)), allowedOrigins: () => here, hosted: deps.secretsFromHoike === true, typing: () => typingOpen, signingIn: () => signingIn }) : raw;
    // With `access` the runner has a secret, so `wall` is the named-secrets one: a plain object, which can be spread.
    const d: BrowserDriver = access !== undefined ? { ...wall, ...withoutPicturesOf(raw, wall, deps.secrets!.get(access.secret)!.value) } : wall;
    started({ kill });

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
      const reuse = own ? sessionReuse(job, raw, deps.savedSessions, deps.secrets!, service, deps.redactToo) : undefined;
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
          await raw.clearCookies?.().catch(() => undefined);
          throw new SignInFailed(`The login service gave the role ${signIn.role} a session, but the app does not show it signed in: what the sign-in's doneWhen looks for did not appear at ${target.baseUrl}. Check "put" in this computer's sign-in file: the cookie or storage key must be the one the app reads.`);
        }
        await reuse?.keep();
      } else if (!reused) await signInWithRecipe(job, { driver: d, key: signInKey, refusedHosts, engine: deps.engine, signal: deps.signal, signedIn: reuse?.keep, device: browser.device });
      here = allowedOrigins;
      signingIn = false;
      if (deps.secretsFromHoike === true || job.kind === 'session') typingOpen = false;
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
      withOriginGuard(withSemanticSig(withSettleOnNavigate(watch.driver)), allowedOrigins, target.baseUrl, refuse, { identityOrigins: rules.identityOrigins }),
      { beforeProgram: () => fence.freeze() },
    );
    return { driver, fence, allowedOrigins, writePolicy: writePolicyOf(rules, mode), close, kill, lost: () => !ours && d.closedReason?.() !== undefined, where: watch.where };
  } catch (err) {
    const waiting = fence.waiting(); // before the proxy closes
    const [why, step] = err instanceof SignInStepStopped ? [err.cause, err.step] : [err, undefined];
    const stopped = browserStopped(why, { phase, since, address, role: signIn.role, step, keyType: deps.keyType, waiting, load: deps.load });
    await kill().catch(() => undefined);
    if (err instanceof SignInFailed || err instanceof PreviewProtected || err instanceof Unreachable) throw err;
    // The preview itself did not open: that is said of the app, not of the runner.
    if (err instanceof DidNotOpenError) throw new Unreachable(err.code !== undefined ? stopped.message : `The preview ${address} did not open.`, err);
    throw stopped;
  }
}
