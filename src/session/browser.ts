import { randomBytes } from 'node:crypto';
import type { Job, JobOf } from '../contract/job.js';
import type { BrowserEnding } from '../contract/session.js';
import { addressVerdict, guardSpecOf, liveHosts, writePolicyOf, type ContractWriteMode, type RunnerSettings } from '../contract/safety.js';
import type { DeviceSpec } from '../control/types.js';
import { NAMED_DEVICES } from '../control/devices.js';
import type { BrowserDriver, RequestGuardSpec } from '../core/driver.js';
import type { WritePolicy } from '../core/fixtures.js';
import { createAgentBrowserDriver } from '../medium/browser/agent-browser-driver.js';
import { assembleInitScript, builtinInitParts, type AssembledInitScript } from '../medium/browser/init-script.js';
import type { InitScriptContext, InitScriptPart } from '../medium/browser/init-script-part.js';
import { withSemanticSig } from '../medium/browser/semantic-sig.js';
import { withSettleOnNavigate } from '../medium/browser/settle.js';
import type { HostAccess } from '../net/host-forwarder.js';
import type { LookupAll } from '../net/public-address.js';
import { deviceClassOf } from '../review/contracts/device.js';
import { withOriginGuard } from '../screens/origin-guard.js';
import { withNamedSecrets } from '../secrets/named-secrets.js';
import { withoutSecrets, type SecretStore } from '../secrets/store.js';
import type { StepEngine } from '../steps/types.js';
import { startNetworkFence, type NetworkFence } from './network-fence.js';
import { withScriptFence } from './script-fence.js';
import { SignInFailed, newSignInKey, signInWithRecipe } from './sign-in.js';

// The browser of one job, a live session or any other, opened in the order Hoʻike's own browsers are: started with its init script on a blank page, the device, the sign-in,
// the blocked routes, the request guard, then a check that all of it is really there. A browser that cannot be held to its rules is not handed out.

export type SessionJob = JobOf<'session'>;

export type SessionDriverFactory = (session: string, opts: { env: NodeJS.ProcessEnv; initScript: AssembledInitScript; requestGuard: RequestGuardSpec }) => BrowserDriver;

export interface OpenBrowserDeps {
  settings: RunnerSettings;
  createDriver?: SessionDriverFactory | undefined;
  /** The secrets steps and sign-in recipes may name. Absent: none, and a job that signs in with a recipe is not opened. */
  secrets?: SecretStore | undefined;
  /** Only the request that sends what the recipe typed may write (`SignInDeps.writesOnce`). Hoʻike's own runner. */
  signInWritesOnce?: boolean | undefined;
  /**
   * The secrets came with the job from Hoʻike (its own runner), whose recipe's sites an Admin approved in person: a value may be typed on them. Absent: a value with no sites
   * of its own is typed only on the target's allowed origins, whatever the recipe says.
   */
  secretsFromHoike?: boolean | undefined;
  /** Runs a sign-in recipe. Default: a new one. */
  engine?: StepEngine | undefined;
  /** In a container: how it reaches the apps of the computer it runs on (`net/host-forwarder.ts`). */
  hostAccess?: HostAccess | undefined;
  signal?: AbortSignal | undefined;
  /** More init-script parts: the measurement observers, for a session that will ask for `checks`. */
  initParts?: readonly InitScriptPart[] | undefined;
  env: NodeJS.ProcessEnv;
  lookup?: LookupAll | undefined;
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
}

const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** The app does not answer from here. The message says what to do about it. */
export class Unreachable extends Error {
  constructor(message: string) { super(message); this.name = 'Unreachable'; }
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
  const productionHosts = [...target.productionHosts, ...deps.settings.productionHosts];
  const allowedOrigins = [...new Set([...target.allowedOrigins, ...rules.identityOrigins])];
  if (signIn.how === 'recipe' && deps.secrets === undefined) throw new SignInFailed('This runner has no named secrets, so it cannot sign in with a recipe.');
  const away = await deps.hostAccess?.unreachable(target.baseUrl);
  if (away !== undefined) throw new Unreachable(away);
  const upstream = deps.env['HOIKE_EGRESS_PROXY']?.trim();
  const fence = await startNetworkFence({
    origins: [...new Set([...allowedOrigins, ...(signIn.how === 'recipe' ? signIn.origins : [])])],
    productionHosts,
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

  try {
    const requestGuard = guardSpecOf(rules, mode);
    const signInKey = signIn.how === 'recipe' ? newSignInKey() : undefined;
    const initScript = assembleInitScript(builtinInitParts({ requestGuard, signInKey, extra: deps.initParts }), initContext(job, mode));
    const env = { ...withoutSecrets(deps.env), HOIKE_EGRESS_PROXY: fence.url, ...(browser.userAgent !== undefined ? { AGENT_BROWSER_USER_AGENT: browser.userAgent } : {}) };
    const make: SessionDriverFactory = deps.createDriver ?? ((name, o) => createAgentBrowserDriver(name, { env: o.env, initScript: o.initScript, requestGuard: o.requestGuard }));
    raw = make(`hks-${randomBytes(8).toString('hex')}`, { env, initScript, requestGuard });
    // On Hoʻike's own runner the values are for the sign-in alone: after it they only redact (a picture must never show one).
    let typingOpen = true;
    let here = [...allowedOrigins, ...(signIn.how === 'recipe' ? signIn.origins : [])];
    const d = deps.secrets !== undefined && deps.secrets.names().length > 0 ? withNamedSecrets(raw, { secrets: deps.secrets, allowedOrigins: () => here, siteless: () => (deps.secretsFromHoike === true ? here : target.allowedOrigins), typing: () => typingOpen }) : raw;
    started({ kill });

    // agent-browser reads the init script and the proxy when the browser STARTS, which is this first command.
    await d.open('about:blank');
    // Desktop too: the browser's own window is shorter than the 1280x800 Hoʻike asks for, and the pictures kept for comparison are looked up by that size.
    if (d.setDevice === undefined) {
      if (browser.device !== 'Desktop') throw new Error('this browser cannot emulate a device');
    } else await d.setDevice(browser.device);
    if (signInKey !== undefined) {
      await signInWithRecipe(job, { driver: d, key: signInKey, productionHosts, engine: deps.engine, signal: deps.signal, writesOnce: deps.signInWritesOnce });
      here = allowedOrigins;
      if (deps.signInWritesOnce === true) typingOpen = false;
    }
    if (rules.blockedRoutes.length > 0 && (await d.blockRoutes?.([...rules.blockedRoutes]))?.applied !== true) throw new Error('the addresses that email people or cost money could not be blocked');
    if ((await d.guardRequests?.(requestGuard))?.applied !== true) throw new Error('the guard that stops writes could not be installed');
    if (d.verifyInitScript !== undefined && !(await d.verifyInitScript()).applied) throw new Error('the guards did not run in the page');

    const refuse = (url: string): string | undefined => {
      const v = addressVerdict(url, { allowedOrigins, productionHosts }, rules);
      return v.ok || v.rule === 'stay_on_allowed_origins' ? undefined : v.why; // the origin guard has its own words for an address outside
    };
    const driver = withScriptFence(
      withOriginGuard(withSemanticSig(withSettleOnNavigate(d), { role: job.work.role }), allowedOrigins, target.baseUrl, refuse, { identityOrigins: rules.identityOrigins }),
      { beforeProgram: () => fence.freeze() },
    );
    return { driver, fence, allowedOrigins, writePolicy: writePolicyOf(rules, mode), close, kill, lost: () => !ours && d.closedReason?.() !== undefined };
  } catch (err) {
    await kill().catch(() => undefined);
    if (err instanceof SignInFailed) throw err;
    throw new Error(`the browser was not opened: ${messageOf(err)}`);
  }
}
