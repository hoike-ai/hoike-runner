import { randomBytes } from 'node:crypto';
import { originOf } from '../contract/parts.js';
import type { Job } from '../contract/job.js';
import { addressVerdict, type RunnerKeyType } from '../contract/safety.js';
import { secretsNamed, type SignIn } from '../contract/sign-in.js';
import { secretNameIn } from '../control/step-schema.js';
import type { JourneyStep } from '../control/types.js';
import type { BrowserDriver } from '../core/driver.js';
import { forwardOptional } from '../medium/browser/forward.js';
import { signInScript } from '../medium/browser/request-guard.js';
import { withSemanticSig } from '../medium/browser/semantic-sig.js';
import { withSettleOnNavigate } from '../medium/browser/settle.js';
import { plainAddresses } from '../net/refused-address.js';
import { isGuardRefusal, withOriginGuard } from '../screens/origin-guard.js';
import { ranOutOfTime } from './stopped.js';
import { createStepEngine, evaluateStory } from '../steps/engine.js';
import { stepBudgetMs } from '../steps/execute-step.js';
import type { SecretStore } from '../secrets/store.js';
import { ranKeysOf } from '../steps/ran.js';
import type { StepContext, StepEngine, StepOutcome } from '../steps/types.js';
import { abortableSleep } from '../steps/wait.js';

// Signs in with a job's recipe: the same step engine as everything else, in a browser that only Hoʻike has touched. The steps name secrets, and the
// browser's wall (`secrets/named-secrets.ts`) types them. A sign-in is usually a POST to the app itself, which a read-only browser refuses, so each document the recipe acts in is let
// through with the browser's own key, and left for good before the work starts (`request-guard.ts`).
// On Hoʻike's own runner less is let through (`writesOnce`): a recipe is a customer's, and that runner writes nothing but the sign-in's own request.

/** The sign-in did not work. The message is for a person, and holds no secret. `cause`: the browser's own error, for this computer's log alone. */
export class SignInFailed extends Error {
  constructor(message: string, cause?: unknown) { super(message, { cause }); this.name = 'SignInFailed'; }
}

/** The browser could not go on at a step of the sign-in. `cause` is its error, whose words are never shown: `browserStopped` says what stalled. */
export class SignInStepStopped extends Error {
  constructor(readonly step: number, override readonly cause: unknown) { super(`the sign-in stopped at step ${String(step)}`); this.name = 'SignInStepStopped'; }
}

/**
 * Why this runner cannot sign in as the job asks, said before any browser opens, or undefined. A customer's runner holds its own secrets; Hoʻike's own is given them with the job.
 * On a customer's runner a recipe that visits a site besides the target's needs each secret it names to be allowed there on this computer: the recipe is Hoʻike's, and where a value
 * is typed is the customer's to say. The answer names the site by its host only, and the line that allows it has a placeholder:
 * anyone who can save a recipe chooses the site, so nothing here is ready to paste. Hoʻike's own runner types only what an Admin approved in person.
 */
export function cannotSignIn(job: { signIn: SignIn; target: Pick<Job['target'], 'allowedOrigins'> }, keyType: RunnerKeyType, secrets: SecretStore | undefined): string | undefined {
  const { signIn } = job;
  if (signIn.how !== 'recipe') return undefined;
  if (keyType === 'hosted' && secrets === undefined) return 'Hoʻike\'s own runner cannot sign in here: it was given no test sign-in for this job. Run this on your own runner, which keeps the secrets';
  if (secrets === undefined) return 'this runner cannot sign in with a recipe: it has no named secrets';
  const missing = secretsNamed(signIn).filter((n) => secrets.get(n) === undefined);
  if (missing.length > 0 && keyType === 'hosted') return `Hoʻike's own runner cannot sign in: it was not given ${missing.join(', ')}`;
  if (missing.length > 0) return `this runner cannot sign in: it has no secret named ${missing.join(', ')}. Add ${missing.length === 1 ? 'it' : 'them'} to the runner's secrets file (HOIKE_SECRETS_FILE), or set ${missing.map((n) => `HOIKE_SECRET_${n.toUpperCase()}`).join(', ')}`;
  if (keyType === 'hosted') return undefined;
  const own = job.target.allowedOrigins;
  const mayType = (name: string, origin: string): boolean => {
    const s = secrets.get(name)!;
    return (s.origins ?? [...own, ...(s.sites ?? [])]).includes(origin);
  };
  for (const origin of signIn.origins) {
    if (own.includes(origin)) continue;
    const not = secretsNamed(signIn).filter((n) => !mayType(n, origin));
    if (not.length === 0) continue;
    return `this runner may not type ${not.join(' or ')} on ${new URL(origin).host}, a site the sign-in recipe from Hoʻike visits. Check that site with whoever set up sign-in. `
      + `Only if it is where you sign in, allow it on this computer: ${not.map((n) => `hoike-runner secrets set ${n} --site <the sign-in site>`).join(' and ')}`;
  }
  return undefined;
}

export const newSignInKey = (): string => randomBytes(24).toString('base64url');

/** What shows that it worked has this long to appear after the last step. */
const DONE_MS = 20_000;
const POLL_MS = 400;
/** On Hoʻike's own runner, the most writes a sign-in may make: a user name and a password on two pages. */
const MAX_WRITES = 2;

export interface SignInDeps {
  /** The browser, with the named-secrets wall around it and no other. */
  driver: BrowserDriver;
  key: string;
  refusedHosts: readonly string[];
  engine?: StepEngine | undefined;
  signal?: AbortSignal | undefined;
  /**
   * Only a click or a key press that follows a typed secret may write, in that one document, and only until the next step or until `doneWhen` holds: that is the sign-in's own request. One write for each different secret name, two at most. Absent: every document the recipe acts in may,
   * as on a customer's runner.
   */
  writesOnce?: boolean | undefined;
  /** A seam for tests. */
  doneMs?: number | undefined;
  /** Called once the sign-in shows that it worked, while the browser is still on the page it landed on: where a customer's runner saves the session (PW1). */
  signedIn?: (() => Promise<void>) | undefined;
}

/**
 * The sites a customer's runner signs in on for this job, and the only ones whose cookies and storage it keeps and loads again (PW1): the app's own, and each site of the recipe
 * where every secret it names may be typed (`secrets set --site`).
 */
export function signInSites(job: { signIn: SignIn; target: Pick<Job['target'], 'allowedOrigins'> }, secrets: SecretStore): string[] {
  const own = job.target.allowedOrigins;
  if (job.signIn.how !== 'recipe') return [...own];
  const names = secretsNamed(job.signIn);
  const mayType = (origin: string): boolean => names.every((n) => {
    const s = secrets.get(n);
    return s !== undefined && (s.origins ?? [...own, ...(s.sites ?? [])]).includes(origin);
  });
  return [...new Set([...own, ...job.signIn.origins.filter(mayType)])];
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

export async function signInWithRecipe(job: Pick<Job, 'target' | 'signIn' | 'safety'>, deps: SignInDeps): Promise<void> {
  if (job.signIn.how !== 'recipe') return;
  const recipe: Extract<SignIn, { how: 'recipe' }> = job.signIn;
  const { target, safety: { rules } } = job;
  const origins = [...new Set([...target.allowedOrigins, ...recipe.origins])];
  const engine = deps.engine ?? createStepEngine();
  const raw = deps.driver;

  const once = deps.writesOnce === true;
  const setWriting = async (key: string): Promise<void> => { await raw.reviewBatch?.([{ kind: 'eval', script: signInScript(key) }]).catch(() => undefined); };
  const letThrough = (): Promise<void> => setWriting(deps.key);
  /** Any other key than the browser's own ends it. On Hoʻike's own runner a hold that did not happen ends the sign-in: the page could still write. */
  const holdToReads = async (): Promise<void> => {
    if (!once) return setWriting('');
    const stopped = new SignInFailed('The sign-in was stopped: the page could not be held to reading.');
    if (raw.reviewBatch === undefined) throw stopped;
    // The batch answers `{ ok: false }` when the page's script fails, and throws only when the whole command does. The guard answers `false` when it holds.
    let answer: Awaited<ReturnType<NonNullable<BrowserDriver['reviewBatch']>>>[number] | undefined;
    try { [answer] = await raw.reviewBatch([{ kind: 'eval', script: signInScript('') }]); } catch { throw stopped; }
    if (answer?.ok !== true || answer.value !== false) throw stopped;
  };
  // Hoʻike's own runner: one write for each different secret typed, and no more than two writes in all, so a recipe cannot click "Delete" and type again to earn a second.
  const typedNames = new Set<string>();
  const earned = new Set<string>();
  const beforeAction = async (event: Parameters<BrowserDriver['dispatch']>[0]): Promise<void> => {
    if (!once) return letThrough();
    const name = secretNameIn(event);
    if (name !== undefined) typedNames.add(name);
    const fresh = [...typedNames].filter((n) => !earned.has(n));
    const sends = (event.kind === 'click' || event.kind === 'press') && fresh.length > 0 && earned.size + fresh.length <= MAX_WRITES;
    if (sends) { for (const n of fresh) earned.add(n); typedNames.clear(); }
    await (sends ? letThrough() : holdToReads());
  };
  /** An action the browser never answered. The step engine makes a failed step of it, in the error's own words. */
  let stalled: { err: unknown } | undefined;
  /** The last error of an action at this step, of any type. */
  let actionError: unknown;
  // Just before each action: the document that is there then is the one that will send it.
  const acting: BrowserDriver = {
    open: (url) => raw.open(url), applyAuth: (s) => raw.applyAuth(s), snapshot: (o) => raw.snapshot(o), close: () => raw.close(), ...forwardOptional(raw),
    dispatch: async (event) => {
      await beforeAction(event);
      try { await raw.dispatch(event); } catch (err) { actionError = err; stalled ??= ranOutOfTime(err) ? { err } : undefined; throw err; }
    },
  };
  const refuse = (url: string): string | undefined => {
    const v = addressVerdict(url, { allowedOrigins: origins, refusedHosts: deps.refusedHosts }, rules);
    return v.ok || v.rule === 'stay_on_allowed_origins' ? undefined : v.why;
  };
  const driver = withOriginGuard(withSemanticSig(withSettleOnNavigate(acting)), origins, target.baseUrl, refuse, {});

  const ran = new Set<string>();
  const refusedWrites = new Set<string>();
  const context = (budgetMs: number): StepContext => ({
    driver, baseUrl: target.baseUrl, allowedOrigins: origins, templates: { gen: { tag: 'signin', now: () => new Date() } }, writes: 'scoped', capture: 'light',
    ranSteps: ran, deadline: Date.now() + budgetMs, ...(deps.signal !== undefined ? { signal: deps.signal } : {}),
    // It is not the app that is on trial here, only whether it lets this person in: `doneWhen` says so.
    guards: { 'no-change': 'off', 'console-error': 'off', 'failed-request': 'off' },
  });
  const told = (): string => (refusedWrites.size > 0 ? ` The page also tried something this job does not allow: ${[...refusedWrites].slice(0, 3).join(', ')}.` : '');

  let last: StepOutcome | undefined;
  if (recipe.steps[0]!.event.kind !== 'navigate') await driver.open(target.baseUrl);
  for (const [i, s] of recipe.steps.entries()) {
    if (deps.signal?.aborted === true) throw new SignInFailed('The sign-in was stopped.');
    const step = s as JourneyStep;
    let o: StepOutcome;
    stalled = undefined as typeof stalled;
    actionError = undefined;
    try {
      o = await engine.execute(step, context(stepBudgetMs(step, undefined)));
    } catch (err) {
      if (isGuardRefusal(err)) throw new SignInFailed(`The sign-in did not work at step ${String(i + 1)}: ${plainAddresses((err as Error).message)}`);
      throw new SignInStepStopped(i + 1, err);
    }
    if (o.status === 'fail' && stalled !== undefined) throw new SignInStepStopped(i + 1, stalled.err);
    for (const b of o.observation?.blockedWrites ?? []) refusedWrites.add(`${b.method} ${b.path}`);
    if (o.status === 'fail') throw new SignInFailed(`The sign-in did not work at step ${String(i + 1)} of ${String(recipe.steps.length)} (${o.action}): ${o.reason ?? 'no reason given'}.${told()}`, actionError);
    if (o.status !== 'skipped') for (const k of ranKeysOf(step.id, o)) ran.add(k);
    last = o;
  }

  const end = Date.now() + (deps.doneMs ?? DONE_MS);
  let missing = '';
  for (;;) {
    // With `once`, the document that sends the sign-in keeps its permission until it is done (it may send a little after the click), and no later document is given one.
    if (!once) await letThrough(); // a page that finishes the sign-in by itself (a code for a session) may have just opened
    const { state } = await engine.observe(context(DONE_MS));
    const { done, unmet } = evaluateStory({ narrative: 'Signed in', doneWhen: recipe.doneWhen }, state, { ranSteps: ran, ...(last?.observation !== undefined ? { observation: last.observation } : {}) });
    const home = target.allowedOrigins.includes(originOf(state.url) ?? '');
    if (done && home) {
      if (once) await holdToReads();
      await deps.signedIn?.().catch(() => undefined);
      break;
    }
    missing = done ? `the browser is still on ${originOf(state.url) ?? 'another site'}` : unmet.join('; ');
    if (Date.now() >= end || deps.signal?.aborted === true) throw new SignInFailed(`The sign-in steps ran, but nothing shows that they worked: ${missing}.${told()}`);
    await abortableSleep(POLL_MS, deps.signal);
  }

  // The documents that could write are left, in every tab, and what was sent to them (the key) is forgotten.
  const tabs = await raw.tabs?.().catch(() => []) ?? [];
  for (const t of tabs) if (!t.active) await raw.closeTab?.(t.id);
  await raw.open('about:blank');
  raw.takeCommandLog?.();
}
