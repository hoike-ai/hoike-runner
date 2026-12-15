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
import { withOriginGuard } from '../screens/origin-guard.js';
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

/** The sign-in did not work. The message is for a person, and holds no secret. */
export class SignInFailed extends Error {
  constructor(message: string) { super(message); this.name = 'SignInFailed'; }
}

/** Why this runner cannot sign in as the job asks, said before any browser opens, or undefined. A customer's runner holds its own secrets; Hoʻike's own is given them with the job. */
export function cannotSignIn(signIn: SignIn, keyType: RunnerKeyType, secrets: SecretStore | undefined): string | undefined {
  if (signIn.how !== 'recipe') return undefined;
  if (keyType === 'hosted' && secrets === undefined) return 'Hoʻike\'s own runner cannot sign in here: it was given no test sign-in for this job. Run this on your own runner, which keeps the secrets';
  if (secrets === undefined) return 'this runner cannot sign in with a recipe: it has no named secrets';
  const missing = secretsNamed(signIn).filter((n) => secrets.get(n) === undefined);
  if (missing.length > 0 && keyType === 'hosted') return `Hoʻike's own runner cannot sign in: it was not given ${missing.join(', ')}`;
  return missing.length === 0 ? undefined : `this runner cannot sign in: it has no secret named ${missing.join(', ')}. Add ${missing.length === 1 ? 'it' : 'them'} to the runner's secrets file (HOIKE_SECRETS_FILE), or set ${missing.map((n) => `HOIKE_SECRET_${n.toUpperCase()}`).join(', ')}`;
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
  productionHosts: readonly string[];
  engine?: StepEngine | undefined;
  signal?: AbortSignal | undefined;
  /**
   * Only a click or a key press that follows a typed secret may write, in that one document, and only until the next step or until `doneWhen` holds: that is the sign-in's own request. One write for each different secret name, two at most. Absent: every document the recipe acts in may,
   * as on a customer's runner.
   */
  writesOnce?: boolean | undefined;
  /** A seam for tests. */
  doneMs?: number | undefined;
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
  // Just before each action: the document that is there then is the one that will send it.
  const acting: BrowserDriver = {
    open: (url) => raw.open(url), applyAuth: (s) => raw.applyAuth(s), snapshot: (o) => raw.snapshot(o), close: () => raw.close(), ...forwardOptional(raw),
    dispatch: async (event) => { await beforeAction(event); await raw.dispatch(event); },
  };
  const refuse = (url: string): string | undefined => {
    const v = addressVerdict(url, { allowedOrigins: origins, productionHosts: deps.productionHosts }, rules);
    return v.ok || v.rule === 'stay_on_allowed_origins' ? undefined : v.why;
  };
  const driver = withOriginGuard(withSemanticSig(withSettleOnNavigate(acting), { role: recipe.role }), origins, target.baseUrl, refuse, {});

  const ran = new Set<string>();
  const refusedWrites = new Set<string>();
  const context = (budgetMs: number): StepContext => ({
    driver, baseUrl: target.baseUrl, allowedOrigins: origins, templates: { fixture: {}, gen: { tag: 'signin', now: () => new Date() } }, writes: 'scoped', capture: 'light',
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
    try {
      o = await engine.execute(step, context(stepBudgetMs(step, undefined)));
    } catch (err) {
      throw new SignInFailed(`The sign-in did not work at step ${String(i + 1)}: ${err instanceof Error ? err.message : 'no page'}`);
    }
    for (const b of o.observation?.blockedWrites ?? []) refusedWrites.add(`${b.method} ${b.path}`);
    if (o.status === 'fail') throw new SignInFailed(`The sign-in did not work at step ${String(i + 1)} of ${String(recipe.steps.length)} (${o.action}): ${o.reason ?? 'no reason given'}.${told()}`);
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
