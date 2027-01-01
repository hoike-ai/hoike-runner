import { randomBytes } from 'node:crypto';
import { originOf } from '../contract/parts.js';
import type { Job } from '../contract/job.js';
import { addressVerdict, type RunnerKeyType } from '../contract/safety.js';
import { secretsNamed, sitesTypedOn, type SignIn } from '../contract/sign-in.js';
import { blockedCallsWords, providerCallsWords } from '../contract/sign-in-calls.js';
import { inboxWantIn, secretNameIn } from '../control/step-schema.js';
import type { DeviceSpec, JourneyStep } from '../control/types.js';
import type { BlockedWrite, BrowserDriver, SignInWrites } from '../core/driver.js';
import { forwardOptional } from '../medium/browser/forward.js';
import { PROVIDER, READ_ONLY, SIGN_IN_COOKIE, SOCKET, UNLISTED_SITE, refusedScript, releaseScript, signInCallsMarker, signInMarker, signInScript, signInWhereScript, unlistedSitesScript, waitsScript } from '../medium/browser/request-guard.js';
import { withSemanticSig } from '../medium/browser/semantic-sig.js';
import { withSettleOnNavigate } from '../medium/browser/settle.js';
import { plainAddresses } from '../net/refused-address.js';
import { scrubUrl } from '../replay/scrub.js';
import { isGuardRefusal, withOriginGuard } from '../screens/origin-guard.js';
import type { FailedPage } from './failed-page.js';
import { ranOutOfTime } from './stopped.js';
import { withoutUnseenFields } from './unseen-field.js';
import { createStepEngine, evaluateStory } from '../steps/engine.js';
import { stepBudgetMs } from '../steps/execute-step.js';
import type { SecretStore } from '../secrets/store.js';
import { ranKeysOf } from '../steps/ran.js';
import { summarizeChanges } from '../steps/changes.js';
import type { PageState, StepContext, StepEngine, StepOutcome } from '../steps/types.js';
import { abortableSleep } from '../steps/wait.js';

// Signs in with a job's recipe: the same step engine as everything else, in a browser that only Hoʻike has touched. The steps name secrets, and the
// browser's wall (`secrets/named-secrets.ts`) types them. A sign-in is usually a POST to the app itself, which a read-only browser refuses, so the runner lets the sign-in's own writes
// through, counted, with the browser's own key (`request-guard.ts`): none before a secret is typed, then one for each secret typed and one for the page the
// sign-in comes back to. A mailed code counts twice: many pages send it by themselves as its last digit goes in, and others wait for a click. The browser's network guard keeps the
// count (`limitSignIn`), so it holds for what no page's guard sees too, and for a write the provider sends back to the app. Nothing else a recipe does may write on the app, on any
// runner: an agent can save a recipe, and its other steps would change data where nothing may. The calls a
// person said are part of signing in (`calls`) pass all through it and aren't counted. What goes to the recipe's sign-in site itself (the identity provider) is not limited.

/** The sign-in did not work. The message is for a person, and holds no secret. `cause`: the browser's own error, for this computer's log alone. */
export class SignInFailed extends Error {
  /** What the page showed then. Set before its browser is closed (`openSessionBrowser`); absent when it could not be looked at. */
  page?: FailedPage;
  constructor(message: string, cause?: unknown) { super(message, { cause }); this.name = 'SignInFailed'; }
}

/** The browser could not go on at a step of the sign-in. `cause` is its error, whose words are never shown: `browserStopped` says what stalled. */
export class SignInStepStopped extends Error {
  constructor(readonly step: number, override readonly cause: unknown, /** The calls that were stopped on the way, in words. */ readonly calls: string) { super(`the sign-in stopped at step ${String(step)}`); this.name = 'SignInStepStopped'; }
}

const NAMES_NO_SECRET = 'this sign-in recipe types no named secret, so it is not a sign-in. Save one that types the test user name and password by name, such as {{secret.owner_password}}';

/** A mailed code among what a sign-in typed. No secret is named so. */
const MAILED_CODE = 'the mailed code';

/** Who the refusal below tells what to run: the product a job from Hoʻike is for. Absent: Claude used this runner directly, and no role of Hoʻike's is there to name. */
export interface SignInFor { product?: string | undefined; /** The job can ask Hoʻike for the code mailed to its test account. */ readsMail?: boolean | undefined }

/**
 * Why this runner cannot sign in as the job asks, said before any browser opens, or undefined. A customer's runner holds its own secrets; Hoʻike's own is given them with the job.
 * On both, each secret the recipe names must be confirmed for the address the job opens and for every other site of the recipe, or accepted there by Hoʻike on a Local or Test
 * environment (both are its `origins` by now): the address and the recipe are Hoʻike's to send and anyone may have changed them since. The answer names each new site, and the one
 * command that shows it and asks.
 */
export function cannotSignIn(job: { signIn: SignIn; target: Pick<Job['target'], 'baseUrl'> }, keyType: RunnerKeyType, secrets: SecretStore | undefined, by: SignInFor = {}): string | undefined {
  const { signIn } = job;
  if (signIn.how !== 'recipe') return undefined;
  if (by.readsMail !== true && signIn.steps.some((s) => inboxWantIn(s.event) !== undefined)) return 'this sign-in asks for a mailed code ({{inbox.code}}), and no mail can be read here: only a job from Hoʻike has a test inbox';
  const names = secretsNamed(signIn);
  if (names.length === 0) return NAMES_NO_SECRET;
  if (keyType === 'hosted' && secrets === undefined) return 'Hoʻike\'s own runner cannot sign in here: it was given no test sign-in for this job. Run this on your own runner, which keeps the secrets';
  if (secrets === undefined) return 'this runner cannot sign in with a recipe: it has no named secrets';
  const missing = names.filter((n) => secrets.get(n) === undefined);
  if (missing.length > 0 && keyType === 'hosted') return `Hoʻike's own runner cannot sign in: it was not given ${missing.join(', ')}`;
  if (missing.length > 0) return `this runner cannot sign in: it has no secret named ${missing.join(', ')}. Add ${missing.length === 1 ? 'it' : 'them'} to the runner's secrets file (HOIKE_SECRETS_FILE), or set ${missing.map((n) => `HOIKE_SECRET_${n.toUpperCase()}`).join(', ')}`;
  const unconfirmed = (site: string): string[] => names.filter((n) => secrets.get(n)!.origins?.includes(site) !== true);
  const sites = sitesTypedOn(signIn, job.target.baseUrl).filter((s) => unconfirmed(s).length > 0);
  if (sites.length === 0) return undefined;
  const not = [...new Set(sites.flatMap(unconfirmed))];
  const said = `may not type ${not.join(' or ')} on ${sites.join(' or ')}: nobody confirmed ${sites.length === 1 ? 'that site' : 'those sites'} for ${not.length === 1 ? 'it' : 'them'}`;
  if (keyType === 'hosted') return `Hoʻike's own runner ${said}. An Admin confirms ${sites.length === 1 ? 'it' : 'them'} on the environment’s Test accounts tab`;
  return `this runner ${said} on its computer. Check with whoever set up sign-in that ${sites.length === 1 ? 'it is' : 'they are'} yours. Then run there: `
    + (by.product !== undefined ? confirmLine(signIn.role, by.product) : `hoike-runner secrets confirm ${not.join(' ')}`);
}

/** A word that is safe on a command line as it is. Anything else is never put in a line a person copies. */
const PLAIN = /^[A-Za-z0-9][A-Za-z0-9_.:-]*$/;
/** The one command that shows a role's new sites and asks the person about them. */
export const confirmLine = (role: string, product: string): string => `hoike-runner secrets confirm --role ${PLAIN.test(role) ? role : '<role>'} --product ${PLAIN.test(product) ? product : '<key>'}`;

export const newSignInKey = (): string => randomBytes(24).toString('base64url');

/** What shows that it worked has this long to appear after the last step. */
const DONE_MS = 20_000;
const POLL_MS = 400;
/** The most of a failed step's reason that is told: a sign-in check keeps the start of the whole, and what comes after it says what to do. */
const MAX_REASON = 160;

const LOOPBACK = /^(localhost|.*\.localhost|127(\.\d+){3}|\[::1\])$/;
/** Where the environment's own apps are: not every address it lists, which may be a sign-in provider's. */
export const appOriginsOf = (target: Pick<Job['target'], 'baseUrl' | 'baseUrls'>): string[] =>
  [...new Set([target.baseUrl, ...Object.values(target.baseUrls)].map(originOf).filter((o): o is string => o !== undefined))];

/**
 * A recipe's other sites: `provider`, which a sign-in may send anything, and `app`, which are on one of the app's own hosts at any port or scheme and so are held to the app's
 * rules. On this computer each port is a site of its own.
 */
export function splitSignInSites(sites: readonly string[], appOrigins: readonly string[]): { provider: string[]; app: string[] } {
  const hostOf = (o: string): string => new URL(o).hostname.replace(/\.+$/, '').replace(/^www\./, '');
  const own = new Set(appOrigins.map(hostOf).filter((h) => !LOOPBACK.test(h)));
  const isApp = (o: string): boolean => appOrigins.includes(o) || own.has(hostOf(o));
  return { provider: sites.filter((o) => !isApp(o)), app: sites.filter(isApp) };
}

export interface SignInDeps {
  /** The browser, with the named-secrets wall around it and no other. */
  driver: BrowserDriver;
  key: string;
  refusedHosts: readonly string[];
  engine?: StepEngine | undefined;
  signal?: AbortSignal | undefined;
  /** What the browser is set to, for the reason a sign-in failed. */
  device?: DeviceSpec | undefined;
  /** A seam for tests. */
  doneMs?: number | undefined;
}

/**
 * The sites a customer's runner signs in on for this job, and the only ones whose cookies and storage it keeps and loads again (PW1): the app's own, and each site of the recipe
 * that is confirmed for every secret it names. The recipe's are the sign-in provider's own, and an app's session may live there: some providers keep the cookie that renews
 * it on their own subdomain of the app's domain, and the token the app itself holds lasts a minute. A provider's site the recipe doesn't name is never guessed.
 */
export function signInSites(job: { signIn: SignIn; target: Pick<Job['target'], 'allowedOrigins'> }, secrets: SecretStore): string[] {
  const own = job.target.allowedOrigins;
  if (job.signIn.how !== 'recipe') return [...own];
  const names = secretsNamed(job.signIn);
  return [...new Set([...own, ...job.signIn.origins.filter((o) => names.every((n) => secrets.get(n)?.origins?.includes(o) === true))])];
}

/** How long a reused session has to show that it is signed in. */
const REUSE_MS = 6_000;

/**
 * Whether the browser, with a saved session loaded, is signed in already (PW1): it opens the app's address and asks the recipe's own `doneWhen`, on the app's own sites. It only
 * looks: nothing is typed and nothing is let through, so the page can't write. It leaves the browser as a sign-in does, on a blank page with every other tab closed.
 */
export async function signedInAlready(job: Pick<Job, 'target' | 'signIn' | 'safety'>, deps: Pick<SignInDeps, 'driver' | 'refusedHosts' | 'engine' | 'signal' | 'doneMs'>): Promise<boolean> {
  if (job.signIn.how !== 'recipe') return false;
  const recipe = job.signIn;
  const { target, safety: { rules } } = job;
  const engine = deps.engine ?? createStepEngine();
  const raw = deps.driver;
  const refuse = (url: string): string | undefined => {
    const v = addressVerdict(url, { allowedOrigins: target.allowedOrigins, refusedHosts: deps.refusedHosts }, rules);
    return v.ok || v.rule === 'stay_on_allowed_origins' ? undefined : v.why;
  };
  const driver = withOriginGuard(withSemanticSig(withSettleOnNavigate(raw)), [...target.allowedOrigins], target.baseUrl, refuse, {});
  const context: StepContext = {
    driver, baseUrl: target.baseUrl, allowedOrigins: [...target.allowedOrigins], templates: { gen: { tag: 'signin', now: () => new Date() } }, writes: 'none', capture: 'light',
    ranSteps: new Set(), deadline: Date.now() + REUSE_MS, ...(deps.signal !== undefined ? { signal: deps.signal } : {}), guards: { 'no-change': 'off', 'console-error': 'off', 'failed-request': 'off' },
  };
  let ok = false;
  try {
    await driver.open(target.baseUrl);
    const end = Date.now() + (deps.doneMs ?? REUSE_MS);
    for (;;) {
      const { state } = await engine.observe(context);
      const { done } = evaluateStory({ narrative: 'Signed in', doneWhen: recipe.doneWhen }, state, { ranSteps: new Set() });
      if (done && target.allowedOrigins.includes(originOf(state.url) ?? '')) { ok = true; break; }
      if (Date.now() >= end || deps.signal?.aborted === true) break;
      await abortableSleep(POLL_MS, deps.signal);
    }
  } catch {
    ok = false;
  }
  const tabs = await raw.tabs?.().catch(() => []) ?? [];
  for (const t of tabs) if (!t.active) await raw.closeTab?.(t.id).catch(() => undefined);
  await raw.open('about:blank');
  raw.takeCommandLog?.();
  return ok;
}

/** What a failed sign-in says of the sites that its pages tried to send to and the recipe doesn't name, or nothing. */
function unlistedSitesWords(sites: readonly string[]): string {
  const named = sites.filter((s) => originOf(s) === s).slice(0, 3);
  if (named.length === 0) return '';
  const one = named.length === 1;
  return ` The sign-in page tried to send to ${named.join(' and ')} but the recipe doesn’t name ${one ? 'it' : 'them'}, so Hoʻike stopped it. If ${one ? 'that site is' : 'those sites are'} part of signing in, add ${one ? 'it' : 'them'} to the recipe's origins.`;
}

/** How the page was shown: a phone's size in Chrome is not that phone's own browser, and the reason must not read as if it were. */
const sizeInChrome = (device: DeviceSpec | undefined): string =>
  (device === undefined || device === 'Desktop' ? '' : ` (${typeof device === 'string' ? `${device} size in Chrome, with touch` : `${String(device.width)} by ${String(device.height)} size in Chrome`})`);

/**
 * A click after which the page is still as it was, and why that may be: where its element is now. Empty when the page did change, or when there is no telling.
 * `now` must be the last page read: the boxes are of its refs. A disabled one is never clicked, and its step says so itself.
 */
async function unansweredClick(clicked: StepOutcome | undefined, now: PageState, driver: BrowserDriver, device: DeviceSpec | undefined): Promise<string> {
  const { target, before } = clicked ?? {};
  if (target === undefined || before === undefined || !summarizeChanges(before, now, []).none) return '';
  const el = now.snapshot.elements.find((e) => e.ref === target.ref && e.role === target.role && e.name === target.name);
  const boxes = await driver.elementBoxes?.().catch(() => undefined);
  const said = `The click on "${target.name ?? target.role}" changed nothing on the page${sizeInChrome(device)}`;
  if (el === undefined || boxes === undefined) return ` ${said}.`;
  const at = boxes.byRef[el.ref];
  if (at === undefined) return ` ${said}.`;
  const [x, y] = [at.box.x + at.box.width / 2, at.box.y + at.box.height / 2];
  if (x < 0 || y < 0 || x >= boxes.viewport.width || y >= boxes.viewport.height) return ` ${said}: it is off the screen.`;
  if (at.hidden === true) return ` ${said}: something on the page covers it.`;
  return ` ${said}: it is on the screen, enabled, and nothing covers it.`;
}

/**
 * What may write on the app: the recipe's `calls`, and a click or a key press that follows a typed secret, once for each different secret name, and what the pages it leads to send by
 * themselves while the sign-in still needs it (a callback page's POST). One more than the secrets typed, in all. Any later action on the app's own pages ends it, and so does `doneWhen`.
 */
export async function signInWithRecipe(job: Pick<Job, 'target' | 'signIn' | 'safety'>, deps: SignInDeps): Promise<void> {
  if (job.signIn.how !== 'recipe') return;
  const recipe: Extract<SignIn, { how: 'recipe' }> = job.signIn;
  const { target, safety: { rules } } = job;
  const origins = [...new Set([...target.allowedOrigins, ...recipe.origins])];
  const engine = deps.engine ?? createStepEngine();
  const raw = deps.driver;

  const notHeld = (): SignInFailed => new SignInFailed('The sign-in was stopped: the page could not be held to reading.');
  /** What the app was let be sent so far, and whether the sign-in was sent at all: only then does anything that waits go. */
  let spent = 0;
  let under = false;
  /** The calls a person said are part of signing in pass all through it. */
  const hasCalls = (recipe.calls?.length ?? 0) > 0;
  const marks = { under: signInMarker(deps.key), calls: signInCallsMarker(deps.key), off: 'done' };
  let marked: keyof typeof marks = 'off';
  const appHosts = [...new Map(target.allowedOrigins.map((o) => { const u = new URL(o); return [u.hostname, u] as const; })).values()];
  /** Tells the app's pages to come, as they start, that a sign-in is under way. Without it their writes are refused, never let through, so a failure costs the sign-in at most. */
  const mark = async (on: boolean, over = false): Promise<void> => {
    under = on;
    await hold(over);
    const next = on ? 'under' : hasCalls && !over ? 'calls' : 'off';
    if (marked === next) return;
    marked = next;
    await raw.applyAuth({
      role: recipe.role, cookies: appHosts.map((u) => ({ name: SIGN_IN_COOKIE, value: marks[next], url: `${u.origin}/`, ...(next === 'off' ? { expires: 1 } : {}) })),
    }).catch(() => undefined);
  };
  /** What the page answered, or undefined when it did not. */
  const ask = async (script: string): Promise<unknown> => {
    const [answer] = await raw.reviewBatch?.([{ kind: 'eval', script }]).catch(() => []) ?? [];
    return answer?.ok === true ? answer.value : undefined;
  };
  const letThrough = async (): Promise<void> => {
    await mark(true);
    if (await ask(signInScript(deps.key)) !== PROVIDER) spent++;
  };
  /** Any other key than the browser's own ends it. A hold that did not happen ends the sign-in: the page could still write. Answers whether this is a page of the sign-in site. */
  const holdToReads = async (): Promise<boolean> => {
    if (raw.reviewBatch === undefined) throw notHeld();
    // The batch answers `{ ok: false }` when the page's script fails, and throws only when the whole command does. The guard answers `false` when it holds.
    let answers: Awaited<ReturnType<NonNullable<BrowserDriver['reviewBatch']>>>;
    try { answers = await raw.reviewBatch([{ kind: 'eval', script: signInScript('') }, { kind: 'eval', script: signInWhereScript() }]); } catch { throw notHeld(); }
    const [held, where] = answers;
    if (held?.ok !== true || held.value !== false) throw notHeld();
    return where?.ok === true && where.value === PROVIDER;
  };
  // One write for each different secret typed, so a recipe cannot click "Delete" and type again to earn a second. And one for the page the sign-in comes back to.
  const typedNames = new Set<string>();
  const earned = new Set<string>();
  const limit = (): number => earned.size + 1;
  /** Holds the whole browser to what the sign-in may write now, whatever sends it. `over`: it is done. Answers what was sent and stopped so far. */
  const hold = async (over = false): Promise<SignInWrites> => {
    try { return await raw.limitSignIn!(over ? undefined : under ? limit() : 0); } catch { throw notHeld(); }
  };
  /**
   * What waits in the page, asked before a look at it. Only this may go once that look shows the sign-in unfinished: by then the browser may be on the page the sign-in came back to, whose
   * own writes nobody has looked at. Undefined: nothing may go.
   */
  const waits = async (): Promise<string | undefined> => {
    if (!under && !hasCalls) return undefined;
    const seen = await ask(waitsScript());
    return typeof seen === 'string' && seen !== '' ? seen : undefined;
  };
  /** Lets go what the page was waiting to send to the app at `seen`: the sign-in's calls, and the rest as far as the count allows. */
  const release = async (seen: string | undefined): Promise<void> => {
    if (seen === undefined) return;
    spent = Math.max(spent, (await hold()).sent); // what the provider sent back is among them
    const left = under ? Math.max(0, limit() - spent) : 0;
    if (left === 0 && !hasCalls) return;
    const went = await ask(releaseScript(deps.key, left, seen));
    if (typeof went === 'number') spent += went;
  };
  const beforeAction = async (event: Parameters<BrowserDriver['dispatch']>[0]): Promise<void> => {
    const name = secretNameIn(event);
    if (name !== undefined) typedNames.add(name);
    if (inboxWantIn(event) !== undefined && !earned.has(MAILED_CODE)) {
      earned.add(MAILED_CODE);
      typedNames.add(`${MAILED_CODE} sent by a click`);
      await letThrough();
      return;
    }
    const fresh = [...typedNames].filter((n) => !earned.has(n));
    if ((event.kind === 'click' || event.kind === 'press') && fresh.length > 0) {
      for (const n of fresh) earned.add(n);
      typedNames.clear();
      await letThrough();
      return;
    }
    // On the sign-in site a further click ("Stay signed in?") is still the sign-in. On the app it is something else, and so is going to an address.
    if (hasCalls) await ask(releaseScript(deps.key, 0)); // what waits is part of the sign-in, and is not refused with the rest
    if (!await holdToReads() || event.kind === 'navigate') await mark(false);
    if (hasCalls) await ask(releaseScript(deps.key, 0));
  };
  /** An action the browser never answered. The step engine makes a failed step of it, in the error's own words. */
  let stalled: { err: unknown } | undefined;
  /** The last error of an action at this step, of any type. */
  let actionError: unknown;
  /** Until this step acts: what waited before it last read the page. */
  let looking = false;
  let waited: string | undefined;
  // Just before each action: the document that is there then is the one that will send it.
  const acting: BrowserDriver = {
    open: async (url) => { await mark(false); await raw.open(url); }, applyAuth: (s) => raw.applyAuth(s), close: () => raw.close(), ...forwardOptional(raw),
    // A step that waits for the page may be waiting for what the page may not send yet.
    snapshot: async (o) => {
      if (looking) { await release(waited); waited = await waits(); }
      return raw.snapshot(o);
    },
    dispatch: async (event) => {
      looking = false;
      await beforeAction(event);
      try { await raw.dispatch(event); } catch (err) { actionError = err; stalled ??= ranOutOfTime(err) ? { err } : undefined; throw err; }
    },
  };
  const refuse = (url: string): string | undefined => {
    const v = addressVerdict(url, { allowedOrigins: origins, refusedHosts: deps.refusedHosts }, rules);
    return v.ok || v.rule === 'stay_on_allowed_origins' ? undefined : v.why;
  };
  const secretFields = recipe.steps.flatMap((s) => (secretNameIn(s.event) !== undefined && s.targetName !== undefined ? [s.targetName] : []));
  const driver = withOriginGuard(withSemanticSig(withSettleOnNavigate(withoutUnseenFields(acting, secretFields))), origins, target.baseUrl, refuse, {});

  const ran = new Set<string>();
  /** The app's own writes a read-only browser stopped: a person may say one is part of signing in. The rest is what the job's rules never allow. */
  const stoppedCalls = new Set<string>();
  const refusedWrites = new Set<string>();
  /** Those to a site that may be the provider's (`otherOrigins`), as `POST /path`, each with its site. */
  const providerCalls = new Map<string, string>();
  /** Sites a page of the sign-in tried to send to, and the recipe doesn't name. */
  const unlistedSites = new Set<string>();
  const context = (budgetMs: number): StepContext => ({
    driver, baseUrl: target.baseUrl, allowedOrigins: origins, templates: { gen: { tag: 'signin', now: () => new Date() } }, writes: 'scoped', capture: 'light',
    ranSteps: ran, deadline: Date.now() + budgetMs, ...(deps.signal !== undefined ? { signal: deps.signal } : {}),
    // It is not the app that is on trial here, only whether it lets this person in: `doneWhen` says so.
    guards: { 'no-change': 'off', 'console-error': 'off', 'failed-request': 'off' },
  });
  const stoppedWrite = (b: BlockedWrite): void => {
    if (b.method === SOCKET) return;
    if (b.why === UNLISTED_SITE && b.site !== undefined) unlistedSites.add(b.site);
    else if (b.why === READ_ONLY && b.site !== undefined) providerCalls.set(`${b.method} ${scrubUrl(b.path)}`, b.site); // the provider's ids are in it
    else (b.why === READ_ONLY ? stoppedCalls : refusedWrites).add(`${b.method} ${b.path}`);
  };
  /** What was stopped on the way as far as the runner's own connection to the browser heard, in words. It asks no page, so it can be asked of a browser that no longer answers. */
  const heard = async (): Promise<string> => {
    for (const b of (await hold(true).catch(() => undefined))?.stopped ?? []) stoppedWrite(b); // a browser that is gone names none, and the reason stands
    return unlistedSitesWords([...unlistedSites]) + providerCallsWords(providerCalls) + blockedCallsWords([...stoppedCalls]) + other();
  };
  /** The same, and what the page is still waiting to send, which is stopped now. */
  const told = async (): Promise<string> => {
    await ask(signInScript(''));
    try {
      for (const c of JSON.parse(String(await ask(refusedScript()) ?? '[]')) as unknown[]) {
        const [, method, site, path] = typeof c === 'string' ? /^(\S+) (https?:\/\/[^/]+)?(\/.*)$/.exec(c) ?? [] : [];
        if (method !== undefined && path !== undefined) stoppedWrite({ method, path, reason: 'read-only', why: READ_ONLY, ...(site !== undefined ? { site } : {}) });
      }
    } catch { /* the page named none */ }
    try { for (const s of JSON.parse(String(await ask(unlistedSitesScript()) ?? '[]')) as unknown[]) if (typeof s === 'string') unlistedSites.add(s); } catch { /* the page named none */ }
    return heard();
  };
  const other = (): string => (refusedWrites.size > 0 ? ` The page also tried something this job does not allow: ${[...refusedWrites].slice(0, 3).join(', ')}.` : '');

  await mark(false);
  let last: StepOutcome | undefined;
  let clicked: StepOutcome | undefined;
  if (recipe.steps[0]!.event.kind !== 'navigate') await driver.open(target.baseUrl);
  for (const [i, s] of recipe.steps.entries()) {
    if (deps.signal?.aborted === true) throw new SignInFailed(`The sign-in was stopped.${await heard()}`);
    const step = s as JourneyStep;
    looking = true;
    waited = undefined;
    let o: StepOutcome;
    stalled = undefined as typeof stalled;
    actionError = undefined;
    try {
      o = await engine.execute(step, context(stepBudgetMs(step, undefined)));
    } catch (err) {
      if (isGuardRefusal(err)) throw new SignInFailed(`The sign-in did not work at step ${String(i + 1)}: ${plainAddresses((err as Error).message)}${await heard()}`);
      throw new SignInStepStopped(i + 1, err, await heard());
    }
    for (const b of o.observation?.blockedWrites ?? []) stoppedWrite(b);
    if (o.status === 'fail' && stalled !== undefined) throw new SignInStepStopped(i + 1, stalled.err, await heard());
    if (o.event?.kind === 'click' && o.status !== 'skipped') clicked = o;
    if (o.status === 'fail') {
      const unanswered = await unansweredClick(clicked === o && actionError === undefined ? o : undefined, o.after, raw, deps.device);
      throw new SignInFailed(`The sign-in did not work at step ${String(i + 1)} of ${String(recipe.steps.length)} (${o.action}): ${(o.reason ?? 'no reason given').slice(0, MAX_REASON)}.${await told()}${unanswered}`, actionError);
    }
    if (o.status !== 'skipped') for (const k of ranKeysOf(step.id, o)) ran.add(k);
    last = o;
  }

  looking = false;
  const end = Date.now() + (deps.doneMs ?? DONE_MS);
  let missing = '';
  for (;;) {
    // The document that sends the sign-in keeps its permission until it is done (it may send a little after the click). A later page's write goes only while this isn't done.
    const seen = await waits();
    const { state } = await engine.observe(context(DONE_MS));
    const { done, unmet } = evaluateStory({ narrative: 'Signed in', doneWhen: recipe.doneWhen }, state, { ranSteps: ran, ...(last?.observation !== undefined ? { observation: last.observation } : {}) });
    const home = target.allowedOrigins.includes(originOf(state.url) ?? '');
    if (done && home) {
      await holdToReads();
      await mark(false, true);
      break;
    }
    missing = done ? `the browser is still on ${originOf(state.url) ?? 'another site'}` : unmet.join('; ');
    if (Date.now() >= end || deps.signal?.aborted === true) {
      const unanswered = await unansweredClick(clicked, state, raw, deps.device);
      throw new SignInFailed(`The sign-in steps ran, but nothing shows that they worked: ${missing.slice(0, MAX_REASON)}.${await told()}${unanswered}`);
    }
    await release(seen);
    await abortableSleep(POLL_MS, deps.signal);
  }

  // The documents that could write are left, and what was sent to them (the key) is forgotten.
  await leavePages(raw);
  raw.takeCommandLog?.();
}

/** Leaves every page the browser has open: other tabs are closed, and this one is blank. */
export async function leavePages(browser: BrowserDriver): Promise<void> {
  const tabs = await browser.tabs?.().catch(() => []) ?? [];
  for (const t of tabs) if (!t.active) await browser.closeTab?.(t.id);
  await browser.open('about:blank');
}
