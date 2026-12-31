import { sameName } from '../control/near.js';
import { inboxWantIn, secretNameIn } from '../control/step-schema.js';
import { dateSegmentValues, type BrowserDriver, type DateField } from '../core/driver.js';
import type { Diff, EngineEvent } from '../core/types.js';
import type { Check, Condition, GuardSettings, JourneyStep } from '../control/types.js';
import { describeAction, dateFieldElements, resolveStep, type ResolvedStep } from '../screens/step-resolver.js';
import { identify, targetOf, type IdentifiedElement, type ResolvedTarget } from '../screens/identity.js';
import { linkLeavesEnvironment } from '../screens/link-guard.js';
import type { CheckOutcome, MatchedBranch, PageState, StepContext, StepOutcome } from './types.js';
import type { StepObservation } from '../replay/scrub.js';
import { isAllowedUrl } from '../net/origin.js';
import { withoutQuery } from '../net/refused-address.js';
import { ACTIONABLE_KINDS, actionTimeoutOf, awaitActionable } from './actionable.js';
import { checkOutcomeOf, type EvalEnv, type PredicateResult, evaluateCondition } from './conditions.js';
import { describeConditionClause, skipReason } from './describe-condition.js';
import { summarizeChanges } from './changes.js';
import { GuardLedger, isStrict, resolveGuard, type Violation } from './guards.js';
import { readGeometry } from './layout.js';
import { plainError, scriptError } from './plain-error.js';
import { minimalLocator, refind, refindDateField } from './locate.js';
import { sameSegments, segmentsText } from './date-value.js';
import { checkRaw, isStringArray } from './raw.js';
import { rawTypingCheck, secretFieldReason, typedTypingCheck, type TypingCheck } from './secret-field.js';
import { TEXT_REFUSED } from '../contract/safety.js';
import { RUNNER_LIMITS } from '../contract/transport.js';
import { scrubResult } from './scrub-result.js';
import { isOffEnvironment, offEnvironmentMessage, sendBack } from './environment.js';
import { selectorTarget } from '../medium/browser/target-ref.js';
import { restoreStepTemplates, restoreText, resolveStepTemplates, TemplateError } from './templates.js';
import { HIDDEN, collapse, isSensitiveName, pageStateOf, plain, safeValue, valueOfElement } from './util.js';
import { DEFAULT_WAIT_MS, pollUntil, type Sleep } from './wait.js';
import { classifyWrites, failedRequestViolation, socketWarning, writeViolations, type StepFlags } from './write-guard.js';

// The one step executor. It is the only code that turns a journey step into browser actions,
// waits, checks and guards. Live sessions and journey runs both call it, so a step that passed while authoring passes by
// the same rules on replay. It also runs `script` and `raw` steps and selector targets, and every implicit
// guard has a mode (on, warn, off) resolved from the step, the session or journey, the environment flags, then the default.

export interface ExecOptions {
  flags: StepFlags;
  pollMs: number;
  now: () => number;
  sleep: Sleep;
  /** How long a step waits for its target to be there and enabled (default 10 s); a step, session or journey `guards.actionTimeoutMs` beats it. */
  actionTimeoutMs?: number;
}

/** The kinds that stay in the enum but are refused (unsupported_action): no browser verb exists for them. */
export const UNSUPPORTED_KINDS: ReadonlySet<string> = new Set(['fileSelect', 'key', 'systemEvent']);
/** The actions the no-change guard applies to. */
const STATE_CHANGING = new Set(['click', 'fill', 'type', 'select', 'setDate', 'check', 'uncheck']);
/** The kinds a selector can target. */
const SELECTOR_KINDS = new Set(['click', 'hover', 'fill', 'type', 'select', 'check', 'uncheck']);
const CHECKABLE_ROLES = new Set(['checkbox', 'radio', 'switch', 'menuitemcheckbox', 'menuitemradio']);

/**
 * A single step's own budget: the larger of its wait plus 15 s, or 30 s, plus any `when` wait (live-authoring Limits), plus the whole wait
 * for its target when it has one to wait for (an action on a named element: `actionTimeoutMs`, the step's own, else the session's or
 * journey's `context`, else 10 s), so a target that takes its full time still leaves the step's own wait and checks their 15 s.
 */
export function stepBudgetMs(step: Pick<JourneyStep, 'wait' | 'when' | 'guards' | 'event' | 'selector'>, context?: GuardSettings): number {
  const wait = step.wait !== undefined ? (step.wait.timeoutMs ?? DEFAULT_WAIT_MS) : 0;
  const targetWait = ACTIONABLE_KINDS.has(step.event.kind) && step.selector === undefined ? actionTimeoutOf(step, context) : 0;
  const mailWait = inboxWantIn(step.event) !== undefined ? RUNNER_LIMITS.inboxTotalMs : 0;
  return Math.max(wait + 15_000, 30_000) + (step.when?.withinMs ?? 0) + targetWait + mailWait;
}

// ---- validation ----

export type StepProblem = { ok: true } | { ok: false; code: 'invalid_step' | 'unsupported_action'; message: string };

const predicatesOf = (c: Condition): Array<{ kind: string }> => (c.kind === 'any' ? c.of : [c]);

/**
 * Step rules a schema cannot say, checked before any browser work: unsupported actions, a `wait` step without a wait,
 * a `script` or `raw` step without its payload, a selector on a step that cannot take one, and where a condition kind
 * may be used (`request` and `nativeDialog` in checks only, `stepRan` in `when` only). Pure.
 */
export function validateStep(step: JourneyStep): StepProblem {
  const kind = step.event.kind;
  const bad = (message: string): StepProblem => ({ ok: false, code: 'invalid_step', message });
  if (UNSUPPORTED_KINDS.has(kind)) return { ok: false, code: 'unsupported_action', message: `the "${kind}" action is not supported by the live browser` };
  if (kind === 'wait' && step.wait === undefined) return bad('a wait step needs a wait condition');
  if (kind === 'setDate' && typeof step.event.payload !== 'string') return bad('a setDate step needs a payload: YYYY-MM-DD, HH:MM or YYYY-MM-DDTHH:MM');
  if (kind === 'script' && (typeof step.event.payload !== 'string' || step.event.payload.trim() === '')) return bad('a script step needs a payload: the JavaScript to run in the page');
  if (kind === 'raw' && !isStringArray(step.event.payload)) return bad('a raw step needs a payload: the agent-browser command as an array of strings, for example ["get","text","@e3"]');
  if (step.selector !== undefined) {
    if (step.targetName !== undefined || step.event.target !== undefined) return bad('a step has either a selector or a targetName, not both');
    if (!SELECTOR_KINDS.has(kind)) return bad(`a ${kind} step cannot take a selector`);
  }
  const where: Array<[string, Condition[]]> = [
    ['when', step.when ? [step.when.if] : []],
    ['wait', step.wait ? [step.wait.for] : []],
    ['checks', (step.checks ?? []) as Condition[]],
  ];
  for (const [place, conds] of where) {
    for (const c of conds) {
      for (const p of predicatesOf(c)) {
        if (p.kind === 'request' && place !== 'checks') return bad(`a request condition can only be used in checks, not in ${place}`);
        if (p.kind === 'nativeDialog' && place !== 'checks') return bad(`a nativeDialog condition can only be used in checks, not in ${place}`);
        if ((p.kind === 'layout' || p.kind === 'size') && place !== 'checks') return bad(`a ${p.kind} condition can only be used in checks, not in ${place}`);
        if (p.kind === 'stepRan' && place !== 'when') return bad(`a stepRan condition can only be used in when, not in ${place}`);
        if (p.kind === 'matched' && place === 'wait') return bad(`a matched condition can only be used in when or checks, not in ${place}`);
      }
    }
  }
  return { ok: true };
}

/** Parse a reason that starts with a machine code (`invalid_step: ...`). */
export function reasonCode(reason: string | undefined): 'invalid_step' | 'unsupported_action' | 'sensitive_field' | undefined {
  const m = /^(invalid_step|unsupported_action|sensitive_field):/.exec(reason ?? '');
  return m ? (m[1] as 'invalid_step' | 'unsupported_action' | 'sensitive_field') : undefined;
}

// ---- small builders ----

/** A driver's script or raw answer, scrubbed again here (the second wall). A cut result says so. */
function driverResult(res: { value: unknown; truncated: boolean }): unknown {
  const clean = scrubResult(res.value);
  return res.truncated && !(typeof clean === 'object' && clean !== null && 'truncated' in clean) ? { truncated: true, value: clean } : clean;
}

const guardFail = (id: string, label: string, expected: string, actual: string): CheckOutcome => ({ id, kind: 'guard', label, status: 'fail', expected: plain(expected), actual: plain(actual, 400) });
/** `element` for a check or diff about an element that may not have been resolved. */
const elementOf = (el: { identity: string } | undefined): { element?: string } => (el !== undefined ? { element: el.identity } : {});

/** The message a failing check contributes to the outcome's reason. */
export function failureMessage(c: CheckOutcome): string {
  return c.id.startsWith('guard:') ? (c.actual ?? c.label) : `${c.label}: ${c.actual ?? 'failed'}`;
}

function uiMismatch(code: string, message: string, expected: string): Diff {
  return { kind: 'ui-mismatch', expected, actual: message, message: `${code}: ${message}` };
}

// ---- value guards ----

const asList = (payload: unknown): string[] => (Array.isArray(payload) ? payload.map((p) => String(p)) : [String(payload ?? '')]);

/** The value guard after an action (the actions table, "Value guard"). Returns what is wrong, or undefined when it holds or cannot be read. */
function valueViolation(kind: string, payload: unknown, acted: IdentifiedElement | undefined, dateField: DateField | undefined, after: PageState): Violation | undefined {
  if (kind === 'setDate') {
    if (!dateField || typeof payload !== 'string') return undefined;
    const now = refindDateField(after.snapshot, dateField);
    if (!now) return undefined;
    let expected;
    try {
      expected = dateSegmentValues(dateField, payload);
    } catch {
      return undefined;
    }
    return sameSegments(now, expected) ? undefined : { label: `The field "${dateField.name}" shows ${payload}`, expected: payload, actual: `the field shows ${segmentsText(now)}` };
  }
  if (!acted) return undefined;
  const now = refind(after.snapshot, acted);
  if (!now) return undefined;
  const name = acted.name ?? '';
  const element = now.identity;
  if (kind === 'fill' || kind === 'type') {
    const have = now.value;
    if (have === undefined) return undefined;
    const want = collapse(String(payload ?? ''));
    const ok = kind === 'fill' ? collapse(have) === want : collapse(have).endsWith(want);
    return ok ? undefined : {
      element,
      label: `The field "${name}" ${kind === 'fill' ? 'holds' : 'ends with'} the text that was ${kind === 'fill' ? 'filled' : 'typed'}`,
      expected: `${kind === 'fill' ? '' : 'ends with '}"${String(payload ?? '')}"`, actual: `the field holds "${safeValue(name, have) ?? ''}"`,
    };
  }
  if (kind === 'select') {
    const want = asList(payload).map((p) => p.trim());
    const selected = now.options !== undefined ? now.options.filter((o) => o.selected).map((o) => o.label.trim()) : valueOfElement(now) !== undefined ? [valueOfElement(now)!.trim()] : undefined;
    if (selected === undefined) return undefined;
    const ok = want.length === selected.length && want.every((w) => selected.includes(w));
    return ok ? undefined : {
      element,
      label: `The selection in "${name}" is the option that was chosen`, expected: want.map((w) => `"${w}"`).join(', '),
      actual: `the selection is ${selected.length === 0 ? 'empty' : selected.map((x) => `"${x}"`).join(', ')}`,
    };
  }
  if (kind === 'check' || kind === 'uncheck') {
    const checked = (now.states ?? []).includes('checked');
    const want = kind === 'check';
    return checked === want ? undefined : { element, label: `"${name}" is ${want ? 'checked' : 'unchecked'}`, expected: want ? 'checked' : 'unchecked', actual: checked ? 'it is checked' : 'it is unchecked' };
  }
  return undefined;
}

// ---- recording ----

interface RecordInfo {
  acted?: { el: IdentifiedElement; exact: IdentifiedElement[] } | undefined;
  /** A `ref` selector that resolved to a named element: recorded as role + name instead. */
  selectorConverted?: boolean;
}

/** The step as it should be recorded: minimal locator that selects exactly the acted-on element, tokens restored, fragile marked. */
function recordableOf(original: JourneyStep, ctx: StepContext, info: RecordInfo): JourneyStep {
  const restored = restoreStepTemplates(original, ctx.templates);
  const { target: _ref, ...event } = restored.event;
  const rec: Record<string, unknown> = { ...restored, event: { ...event } as EngineEvent };
  delete rec['locator'];
  const { acted } = info;
  if (acted && acted.el.name !== undefined && acted.el.name !== '' && (original.selector === undefined || info.selectorConverted === true)) {
    if (original.targetName === undefined) rec['targetName'] = restoreText(acted.el.name, ctx.templates);
    // The name was typed another way (an ellipsis character for three dots, curly quotes): the recorded step carries the page's own name, so a replay is exact (item 8a).
    else if (original.targetName !== acted.el.name && sameName(original.targetName, acted.el.name)) rec['targetName'] = restoreText(acted.el.name, ctx.templates);
    const { locator } = minimalLocator(acted.exact, acted.el, original.locator);
    if (locator !== undefined) rec['locator'] = locator;
  } else if (original.locator !== undefined) {
    rec['locator'] = original.locator;
  }
  if (info.selectorConverted === true) delete rec['selector'];
  // Less durable than role + name: a script, a raw command or a selector target.
  const kind = original.event.kind;
  if (kind === 'script' || kind === 'raw' || (original.selector !== undefined && info.selectorConverted !== true)) rec['fragile'] = true;
  // A navigate to an address on this environment is recorded as its path, so the journey travels between environments.
  const ev = rec['event'] as EngineEvent;
  if (ev.kind === 'navigate' && typeof ev.payload === 'string' && ctx.baseUrl) {
    try {
      const origin = new URL(ctx.baseUrl).origin;
      if (ev.payload.startsWith(`${origin}/`)) rec['event'] = { ...ev, payload: ev.payload.slice(origin.length) };
    } catch {
      /* keep as written */
    }
  }
  return rec as unknown as JourneyStep;
}

// ---- the executor ----

interface Acting {
  event: EngineEvent;
  target?: ResolvedTarget;
  acted?: IdentifiedElement;
  dateField?: DateField;
}

/** A read of the page no older than this, taken after the last command that could change it, is as good as a new one. */
const REUSE_MS = 2000;

/**
 * The network, console and page-error watch of one step: started before the page is read when the step is sure to run, ended once.
 * `end` is safe to call again, so the executor can always end it: a step that throws or is refused still deletes the
 * driver's temporary record instead of leaking it.
 */
class Watch {
  began = false;
  ended = false;
  /**
   * The network could not be watched (the HAR did not start, or could not be read). The write guards then see nothing, which
   * is not the same as "no writes", so the step says so instead of passing silently.
   */
  lost = false;
  /** What the read-only browser could not prevent. */
  gaps: string[] = [];

  constructor(private readonly driver: BrowserDriver) {}

  async start(): Promise<void> {
    if (this.began || !this.driver.beginObservation) return;
    try {
      await this.driver.beginObservation();
      this.began = true;
    } catch {
      this.lost = true;
    }
  }

  async end(): Promise<StepObservation | undefined> {
    if (!this.began || this.ended || !this.driver.endObservation) return undefined;
    this.ended = true;
    try {
      const { networkUnavailable, guardGaps, ...seen } = await this.driver.endObservation();
      this.gaps = guardGaps ?? [];
      if (networkUnavailable === true) this.lost = true;
      return seen;
    } catch {
      this.lost = true;
      return undefined;
    }
  }
}

export async function executeStep(step: JourneyStep, ctx: StepContext, opts: ExecOptions): Promise<StepOutcome> {
  const watch = new Watch(ctx.driver);
  try {
    return await executeWatched(step, ctx, opts, watch);
  } finally {
    await watch.end();
  }
}

async function executeWatched(step: JourneyStep, ctx: StepContext, opts: ExecOptions, watch: Watch): Promise<StepOutcome> {
  const t0 = opts.now();
  const driver: BrowserDriver = ctx.driver;
  // `reuse`: accept the read a settle or the start of the step just made. A wait that polls reads afresh every time.
  const readState = async (reuse = false): Promise<PageState> => pageStateOf(await driver.snapshot(reuse ? { maxAgeMs: REUSE_MS } : undefined));
  const evalEnv = (state: PageState, observation?: StepObservation): EvalEnv => ({ state, observation, ranSteps: ctx.ranSteps, nativeDialogs: observation?.dialogs });
  const noChanges = (state: PageState): ReturnType<typeof summarizeChanges>['summary'] => summarizeChanges(state, state, []).summary;

  // Watching console, errors and network for this step. It starts BEFORE the page is read when the step is sure to run (no `when`),
  // because the driver reads the page in the same browser command: one command where there were two.
  const startObserving = (): Promise<void> => watch.start();
  const endObservation = (): Promise<StepObservation | undefined> => watch.end();

  // What can be known without the browser: a step that cannot run, and tokens that cannot be resolved.
  const problem = validateStep(step);
  let resolved: JourneyStep | undefined;
  let templateError: string | undefined;
  /** The step uses the mail of the job's own test account: like a named secret's, its value is known to the browser's own wall alone. */
  const mail = inboxWantIn(step.event);
  /** What is typed is a named secret, or a mail's code: the step, its event and its words hold only the name, and the browser's own wall types the value. */
  const typesSecret = secretNameIn(step.event) !== undefined || mail?.want === 'code';
  if (problem.ok && mail !== undefined && driver.readsMail !== true) {
    templateError = 'this step uses a mail sent to a test account, and no mail can be read here: only a job from Hoʻike has a test inbox';
  } else if (problem.ok && typesSecret && driver.typesNamedSecrets !== true) {
    templateError = 'this step types a named secret, and no named secrets are available here: they are kept by a Hoʻike runner on your own computer or network';
  } else if (problem.ok) {
    try {
      resolved = resolveStepTemplates(step, ctx.templates);
    } catch (err) {
      templateError = err instanceof TemplateError ? err.message : String(err);
    }
  }
  if (resolved !== undefined && resolved.when === undefined) await startObserving();

  // The page the step starts on. A page that cannot be read ends the run (the caller treats the throw as "no usable page").
  let before = await readState(true);

  const fail = (reason: string, diffs: Diff[], checks: CheckOutcome[], state: PageState): StepOutcome => ({
    status: 'fail', reason, action: describeAction(step), before, after: state, changes: noChanges(state), checks, writes: [], diffs,
    recordable: recordableOf(step, ctx, {}), timing: { actMs: 0, waitMs: 0, totalMs: opts.now() - t0 },
  });

  // A step never acts on a page that is off the environment. Every other origin check runs when a command is given or
  // just after a step, and the page can move later (a redirect after an awaited call, a setTimeout): the page this step STARTS on is
  // checked here, from the read already made, so it costs no browser command. Nothing is done, and the browser is sent back.
  if (isOffEnvironment(before.url, ctx.allowedOrigins)) {
    const back = await sendBack(driver, ctx);
    let now = before;
    if (back !== undefined) {
      try {
        now = await readState();
      } catch {
        /* the next step reads the page again */
      }
    }
    const message = offEnvironmentMessage(before.url, back, 'step');
    return fail(message, [uiMismatch('outside_environment', message, 'a page on this environment')], [], now);
  }

  if (!problem.ok) return fail(`${problem.code}: ${problem.message}`, [uiMismatch(problem.code, problem.message, 'a valid step')], [], before);
  if (resolved === undefined) return fail(`invalid_step: ${templateError ?? 'a template token could not be resolved'}`, [uiMismatch('invalid_step', templateError ?? 'a template token could not be resolved', 'a known template token')], [], before);
  const action = describeAction(resolved);
  ctx.onStage?.('page_ready');

  // ---- when: conditional step ----
  if (resolved.when !== undefined) {
    const cond = resolved.when.if;
    const polled = await pollUntil({
      initial: before, read: readState, test: (s) => evaluateCondition(cond, evalEnv(s)),
      timeoutMs: resolved.when.withinMs ?? 0, deadline: ctx.deadline, pollMs: opts.pollMs, now: opts.now, sleep: opts.sleep, signal: ctx.signal,
    });
    before = polled.state;
    if (!polled.holds) {
      return {
        status: 'skipped', reason: skipReason(cond), action, event: step.event, before, after: before, changes: noChanges(before), checks: [], writes: [], diffs: [],
        recordable: recordableOf(step, ctx, {}), timing: { actMs: 0, waitMs: polled.waitedMs, totalMs: opts.now() - t0 },
      };
    }
  }

  // ---- observe, resolve, guard ----
  await startObserving(); // a `when` step starts here, once its condition holds

  const diffs: Diff[] = [];
  const errorWords = (err: unknown): string => (ctx.browserWords === true ? (err instanceof Error ? err.message : String(err)) : plainError(err));
  const notPerformed = (why: string): Diff => ({ kind: 'ui-mismatch', expected: action, actual: 'step could not be performed', message: `step could not be performed: ${why}` });
  const ledger = new GuardLedger();
  const guardOf = (name: Parameters<typeof resolveGuard>[0]) => resolveGuard(name, resolved, ctx.guards, opts.flags);
  const acting: Acting = { event: resolved.event };
  let dispatched = false;
  let blocked = false;
  let result: unknown;
  let hasResult = false;
  let readOnly = false;
  let rawArgv: string[] | undefined;
  let suggestion: StepOutcome['suggestion'];
  let selectorConverted = false;
  let sensitive = false;
  /** Text written in the journey goes into a password, token or code field: what such a field holds is hidden, so it is neither compared nor seen to change. */
  let literalInSecretField = false;
  /** A raw typing command whose field could only be told once it had focus (`find first|last|nth ... fill`). */
  let checkFocusAfter = false;

  // A selector target is handed to the driver as the event's target, encoded in `target.ref` (target-ref.ts); `@ref` is an ordinary handle.
  let toResolve = resolved;
  const sel = resolved.selector;
  if (sel !== undefined) {
    toResolve = { ...resolved, event: { ...resolved.event, target: { ref: selectorTarget(sel.by, sel.value, { ...(sel.name !== undefined ? { name: sel.name } : {}), ...(sel.exact !== undefined ? { exact: sel.exact } : {}) }) } } };
  }

  // Actionability auto-wait: an action on a named element waits for it to be there (one element) and enabled before it acts. A target
  // given as a selector goes to the browser as it is (a CSS selector cannot be checked against the page first).
  let readyMs = 0;
  let notReady: { kind: 'absent' | 'tie' | 'disabled'; diff: Diff } | undefined;
  const actionTimeout = actionTimeoutOf(resolved, ctx.guards, opts.actionTimeoutMs);
  if (actionTimeout > 0 && ACTIONABLE_KINDS.has(resolved.event.kind) && resolved.selector === undefined) {
    const ready = await awaitActionable({
      step: resolved, state: before, read: () => readState(), timeoutMs: actionTimeout, deadline: ctx.deadline,
      pollMs: opts.pollMs, now: opts.now, sleep: opts.sleep, signal: ctx.signal,
    });
    before = ready.state;
    readyMs = ready.waitedMs;
    notReady = ready.failure;
  }

  // A disabled target is not a resolution failure (it resolved), so it is reported here; absent and tied targets are reported by the
  // resolver below, with the wait added to its words.
  const r: ResolvedStep = notReady?.kind === 'disabled' ? { ok: false, diff: notReady.diff } : resolveStep(toResolve, before.snapshot, ctx.baseUrl, ctx.allowedOrigins);
  if (!r.ok) {
    diffs.push(notReady?.diff ?? r.diff);
  } else {
    acting.event = r.event;
    if (r.target) acting.target = r.target;
    if (r.dateField) acting.dateField = r.dateField;
    const ref = r.event.target?.ref;
    const all = identify(before.snapshot.elements);
    let found = ref !== undefined ? (r.dateField ? dateFieldElements(before.snapshot) : all).find((e) => e.ref === ref) : undefined;
    // A text or label selector that names exactly one element: that element is the acted-on one.
    if (!found && sel !== undefined && (sel.by === 'text' || sel.by === 'label')) {
      const exact = all.filter((e) => e.name === sel.value);
      const loose = exact.length > 0 ? exact : all.filter((e) => (e.name ?? '').includes(sel.value));
      if (loose.length === 1) {
        found = loose[0];
        acting.target = targetOf(found!);
      }
    }
    if (found) acting.acted = found;
    if (sel !== undefined && found && found.name !== undefined && found.name !== '') {
      if (sel.by === 'ref') {
        selectorConverted = true;
      } else {
        const { locator } = minimalLocator(all.filter((e) => e.name === found.name), found, undefined);
        suggestion = { targetName: found.name, ...(locator !== undefined ? { locator } : {}), why: 'role + name is the more durable way to target this element' };
      }
    }

    const kind = r.event.kind;
    const targetLabel = acting.acted?.name ?? resolved.targetName ?? sel?.value ?? '';

    // The sensitive-field guard (never overridable) reads the field from the step's words first, then from what the page says it is. A raw command,
    // a single key and keyboard typing never reach a password, token or code field; a raw command that cannot name its field first is checked on the focused field after.
    // A named secret goes in by its name: its value is in no step, log or result. A fill or type step may put text written in the journey into a password, token or code field (a wrong password, to test a lockout): that text is in the journey
    // already. Text that holds one of this runner's saved values, in any field and any command, is refused before it reaches the browser (asked on this computer), with one
    // refusal that names nothing (`TEXT_REFUSED`): so a value is only ever typed by its name, and neither the refusal nor the page read back tells a guesser which guess was right.
    let secretWhy: string | undefined;
    let textRefused = false;
    if (!typesSecret && driver.refusesText !== undefined) {
      const into = kind === 'type' ? r.event.target?.ref : undefined;
      for (const t of typeof r.event.payload === 'string' ? [r.event.payload] : Array.isArray(r.event.payload) ? r.event.payload.filter((p): p is string => typeof p === 'string') : []) {
        if (await driver.refusesText(t, into)) textRefused = true;
      }
    }
    if (textRefused) {
      secretWhy = TEXT_REFUSED;
    } else if (typesSecret) {
      /* typed by name */
    } else if (kind === 'fill' || kind === 'type') {
      const field = isSensitiveName(targetLabel) ? `"${targetLabel}"` : await secretFieldReason(driver, r.event.target?.ref);
      if (field !== undefined) literalInSecretField = true;
    } else {
      const typing: TypingCheck | undefined = kind === 'raw' ? undefined : typedTypingCheck(kind, r.event.target?.ref, r.event.payload);
      if (typing?.when === 'before') {
        const why = await secretFieldReason(driver, typing.target);
        if (why !== undefined) secretWhy = `the target is ${why}`;
      }
    }

    if (secretWhy !== undefined) {
      blocked = true;
      sensitive = true;
      ledger.checks.push(textRefused
        ? guardFail('guard:sensitive-field', 'Types only text that may be typed here', 'text that may be typed here', TEXT_REFUSED)
        : { ...guardFail('guard:sensitive-field', targetLabel !== '' && isSensitiveName(targetLabel) ? `Never types into the sensitive field "${targetLabel}"` : 'Never types into a sensitive field', 'a field that is not a password, token or code', `sensitive_field: ${secretWhy}, so nothing was typed`), ...elementOf(acting.acted) });
    } else if (kind === 'select' && acting.acted?.options !== undefined && acting.acted.options.length > 0) {
      const labels = acting.acted.options.map((o) => o.label.trim());
      const missing = asList(r.event.payload).map((p) => p.trim()).find((p) => !labels.includes(p));
      const failed = ledger.apply('option', guardOf('option'), () => missing === undefined ? undefined : {
        label: `The option "${missing}" is in the list`, expected: `one of: ${labels.join(', ')}`, actual: `no such option "${missing}"; options are: ${labels.join(', ')}`,
        ...elementOf(acting.acted),
      });
      if (failed) blocked = true;
    } else if ((kind === 'check' || kind === 'uncheck') && acting.acted && !CHECKABLE_ROLES.has(acting.acted.role) && !(acting.acted.states ?? []).includes('checked')) {
      diffs.push({ kind: 'ui-mismatch', expected: 'a checkbox, radio or switch', actual: acting.acted.identity, message: `${kind} needs a checkbox, radio or switch, but "${targetLabel}" is a ${acting.acted.role}`, ...elementOf(acting.acted) });
    } else if (kind === 'setDate') {
      if (!driver.setDateField) {
        diffs.push(uiMismatch('unsupported_action', 'this browser driver cannot set date fields', 'a driver with setDateField'));
      } else {
        try {
          dateSegmentValues(r.dateField!, String(r.event.payload ?? ''));
        } catch (err) {
          diffs.push(uiMismatch('invalid_step', err instanceof Error ? err.message : String(err), 'a value that fits the field'));
        }
      }
    } else if (kind === 'script') {
      if (!driver.evalScript) diffs.push(uiMismatch('unsupported_action', 'this browser driver cannot run page scripts', 'a driver with evalScript'));
    } else if (kind === 'raw') {
      if (!driver.raw) {
        diffs.push(uiMismatch('unsupported_action', 'this browser driver cannot run raw commands', 'a driver with raw'));
      } else {
        const sensitiveRefs = new Set(before.snapshot.elements.filter((e) => isSensitiveName(e.name)).map((e) => e.ref));
        const rc = checkRaw(r.event.payload, { allowedOrigins: ctx.allowedOrigins, baseUrl: ctx.baseUrl, sensitiveRefs });
        if (!rc.ok) {
          if (rc.code === 'sensitive_field') {
            blocked = true;
            sensitive = true;
            ledger.checks.push(guardFail('guard:sensitive-field', 'Never types into a sensitive field', 'a field that is not a password, token or code', rc.message));
          } else {
            diffs.push(uiMismatch(rc.code, rc.message, 'a command this session may run'));
          }
        } else {
          rawArgv = rc.argv;
          readOnly = rc.readOnly;
          const typing = rawTypingCheck(rc.argv);
          if (typing?.when === 'before') {
            const why = await secretFieldReason(driver, typing.target);
            if (why !== undefined) {
              blocked = true;
              sensitive = true;
              ledger.checks.push(guardFail('guard:sensitive-field', 'Never types into a sensitive field', 'a field that is not a password, token or code', `sensitive_field: the target is ${why}, so nothing was typed`));
            }
          } else if (typing?.when === 'after') {
            checkFocusAfter = true;
          }
        }
      }
    } else if (kind === 'click' && r.event.target) {
      // Read where a click goes BEFORE clicking, so a link off the environment is never loaded.
      const link = await linkLeavesEnvironment(driver, r.event.target.ref, ctx.allowedOrigins);
      if (link.noMatch !== undefined) {
        ctx.heard?.(link.noMatch);
        diffs.push(notPerformed(errorWords(link.noMatch)));
      } else if (link.leaves) {
        diffs.push({
          kind: 'ui-mismatch', expected: 'a link on this environment', actual: link.href !== undefined ? withoutQuery(link.href) : 'unknown address',
          message: `the link leads outside this environment, so it was not clicked${link.why ? ` (${link.why})` : ''}`,
          ...elementOf(acting.acted),
        });
      }
    }
  }

  // Without network evidence the write guards are blind. A step that cannot be checked is not run in a read-only session (it
  // fails closed); in a scoped one it runs with a warning. The same guard modes that judge writes decide (step, journey, flags).
  const evidenceGuard = ctx.writePolicy !== undefined && driver.beginObservation !== undefined ? (ctx.writes === 'none' ? guardOf('unscoped-write') : guardOf('write-not-allowed')) : undefined;
  const passive = acting.event.kind === 'wait' || (acting.event.kind === 'raw' && readOnly);
  let evidenceNoted = false;
  /** Records the lost-evidence finding once. Returns true when it FAILED the step. */
  const noteLostEvidence = (): boolean => {
    if (evidenceNoted || evidenceGuard === undefined || evidenceGuard.mode === 'off' || passive) return false;
    evidenceNoted = true;
    const text = 'network evidence is unavailable, so writes could not be checked';
    if (evidenceGuard.mode === 'on') {
      ledger.checks.push(guardFail('guard:network-evidence', 'The step\'s writes were checked', 'network evidence to check writes against', text));
      return true;
    }
    ledger.checks.push({ id: 'guard:network-evidence', kind: 'guard', label: 'The step\'s writes were checked', status: 'not-applicable', warning: true, expected: plain('network evidence to check writes against'), actual: plain(text, 400) });
    ledger.warnings.push(text);
    return false;
  };
  if (r.ok && diffs.length === 0 && !blocked && watch.lost && noteLostEvidence()) blocked = true;

  if (r.ok && diffs.length === 0 && !blocked) ctx.onStage?.('target_found');

  // ---- the dialog answer ----
  // The page's native dialogs are answered by Hoʻike's shim, never by the page's own blocking call. Dismiss is the shim's default (and costs no command); a step's
  // `dialog`, or the session's or journey's, is set for the document the step acts in, and put back after it when it was the step's own.
  const dialogAnswer = resolved.dialog ?? ctx.dialogPolicy;
  let dialogSet = false;
  if (r.ok && diffs.length === 0 && !blocked && dialogAnswer !== undefined && driver.setDialogPolicy !== undefined) {
    try {
      await driver.setDialogPolicy(dialogAnswer);
      dialogSet = true;
    } catch (err) {
      ledger.warnings.push(`the step's dialog answer could not be set, so a native dialog is dismissed: ${plain(errorWords(err), 200)}`);
    }
  }

  // ---- act ----
  const actStart = opts.now();
  if (r.ok && diffs.length === 0 && !blocked) {
    try {
      if (acting.event.kind === 'setDate') {
        await driver.setDateField!(acting.dateField!, String(acting.event.payload ?? ''));
      } else if (acting.event.kind === 'script') {
        result = driverResult(await driver.evalScript!(String(acting.event.payload)));
        hasResult = true;
      } else if (acting.event.kind === 'raw') {
        result = driverResult(await driver.raw!(rawArgv ?? []));
        hasResult = true;
      } else if (acting.event.kind !== 'wait') {
        await driver.dispatch(acting.event);
      }
      dispatched = true;
    } catch (err) {
      ctx.heard?.(err);
      const ownScript = acting.event.kind === 'script' || (acting.event.kind === 'raw' && rawArgv?.[0] === 'eval');
      diffs.push(notPerformed((ownScript ? scriptError(err) : undefined) ?? errorWords(err)));
    }
  }
  const actMs = opts.now() - actStart;

  // `find first|last|nth ... fill|type` could not name its field first: the field that now has focus is the one that was typed into.
  // The text is already in the page, but it is never kept: the step fails, and its payload is hidden everywhere it could be stored.
  if (checkFocusAfter && dispatched) {
    const why = await secretFieldReason(driver, undefined);
    if (why !== undefined) {
      sensitive = true;
      ledger.checks.push(guardFail('guard:sensitive-field', 'Never types into a sensitive field', 'a field that is not a password, token or code', `sensitive_field: the command typed into ${why}; the text is not kept`));
    }
  }

  // ---- wait ----
  const performed = dispatched || (r.ok && acting.event.kind === 'wait' && diffs.length === 0 && !blocked);
  if (performed) ctx.onStage?.('action_done');
  const waitStart = opts.now();
  let after: PageState;
  let waitCheck: CheckOutcome | undefined;
  if (resolved.wait !== undefined && performed) {
    const cond = resolved.wait.for;
    const polled = await pollUntil({
      initial: await readState(true), read: () => readState(), test: (s) => evaluateCondition(cond, evalEnv(s)),
      timeoutMs: resolved.wait.timeoutMs ?? DEFAULT_WAIT_MS, deadline: ctx.deadline, pollMs: opts.pollMs, now: opts.now, sleep: opts.sleep, signal: ctx.signal,
    });
    after = polled.state;
    const last: PredicateResult = polled.last;
    waitCheck = {
      id: 'step:wait', kind: 'wait', label: `Waits until ${describeConditionClause(cond)}`, status: polled.holds ? 'pass' : 'fail',
      expected: last.expected, actual: polled.holds ? last.actual : plain(`${polled.cancelled ? 'cancelled' : `timed out after ${String(resolved.wait.timeoutMs ?? DEFAULT_WAIT_MS)} ms`}: ${last.actual}`, 400),
      ...(polled.holds && last.branch !== undefined ? { branch: last.branch } : {}),
      ...(last.element !== undefined ? { element: last.element } : {}),
    };
  } else {
    after = blocked ? before : await readState(true);
  }
  const waitMs = opts.now() - waitStart;
  if (performed && waitCheck?.status !== 'fail') ctx.onStage?.('page_settled');
  const observation = await endObservation();
  // A step's own answer ends with the step: the session's or journey's goes back (nothing to send when the step had none of its own, or neither exists).
  if (dialogSet && resolved.dialog !== undefined) await driver.setDialogPolicy!(ctx.dialogPolicy).catch(() => undefined);

  // A script or a raw command can load another page: never leave the environment (the origin guard, after the fact).
  if (ctx.allowedOrigins !== undefined && isAllowedUrl(before.url, ctx.allowedOrigins) && !isAllowedUrl(after.url, ctx.allowedOrigins)) {
    diffs.push({ kind: 'ui-mismatch', expected: 'a page on this environment', actual: withoutQuery(after.url), message: 'the step left this environment, so the browser was sent back' });
    try {
      await driver.open(before.url);
      after = await readState();
    } catch {
      /* the next step reads the page again */
    }
  }

  // ---- changes and guards ----
  const { writes, whyNot, sockets } = classifyWrites(observation, ctx.writes, ctx.writePolicy, { before: before.url, after: after.url });
  const notOpened = socketWarning(sockets);
  if (notOpened !== undefined) ledger.warnings.push(notOpened);
  const { none, summary } = summarizeChanges(before, after, writes);
  if (watch.lost && performed && diffs.length === 0) noteLostEvidence();

  if (performed && diffs.length === 0) {
    const kind = acting.event.kind;
    // What a secret's field holds is hidden from here, so it can be neither compared nor seen to change.
    if (!typesSecret && !literalInSecretField && (kind === 'fill' || kind === 'type' || kind === 'select' || kind === 'setDate' || kind === 'check' || kind === 'uncheck')) {
      ledger.apply('value', guardOf('value'), () => valueViolation(kind, acting.event.payload, acting.acted, acting.dateField, after));
    }
    if (STATE_CHANGING.has(kind) && !typesSecret && !literalInSecretField) {
      ledger.apply('no-change', guardOf('no-change'), () => none ? {
        label: 'The step changed something on the page', expected: 'something on the page to change',
        actual: 'nothing changed: the address, elements, text, values, states and dialogs are the same, and no write request was made. If this is expected, add guards: {"no-change": "off"} to the step',
      } : undefined);
    }
    if (ctx.writePolicy !== undefined) {
      const v = writeViolations({ writes, whyNot });
      if (ctx.writes === 'none') ledger.apply('unscoped-write', guardOf('unscoped-write'), () => v.unscoped);
      else ledger.apply('write-not-allowed', guardOf('write-not-allowed'), () => v.notAllowed);
      ledger.apply('denied-write', guardOf('denied-write'), () => v.denied);
      ledger.apply('failed-request', guardOf('failed-request'), () => failedRequestViolation(v, isStrict(resolved, ctx.guards)));
    }
    ledger.apply('console-error', guardOf('console-error'), () => {
      const errs = (observation?.console ?? []).filter((c) => c.level === 'error' || c.level === 'pageerror');
      if (errs.length === 0) return undefined;
      const list = plain(errs.slice(0, 3).map((c) => c.text).join(' | '), 400);
      return { label: 'The step logged no console or page errors', expected: 'no console errors', actual: `${String(errs.length)} console error${errs.length === 1 ? '' : 's'}: ${list}`, warning: `console error: ${list}` };
    });
  }

  // ---- explicit checks ----
  const explicit: CheckOutcome[] = [];
  if (waitCheck) explicit.push(waitCheck);
  if (performed && diffs.length === 0 && !blocked) {
    const stepChecks = resolved.checks ?? [];
    // Layout and size checks need boxes and line counts: ONE page call for every element they name (layout checks, LC-1).
    // With the layout guard off nothing is measured for the top-level layout and size checks: `off` does not look (a check inside an `any` still needs the page).
    const layoutGuard = guardOf('layout');
    const measured = layoutGuard.mode === 'off' ? stepChecks.filter((c) => c.kind !== 'layout' && c.kind !== 'size') : stepChecks;
    const geometry = await readGeometry(driver, measured as Condition[], after.snapshot);
    const env: EvalEnv = { ...evalEnv(after, observation), geometry };
    let skippedNoted = false;
    const noteSkipped = (mode: 'warn' | 'off'): void => {
      if (skippedNoted || layoutGuard.source === 'default') return;
      skippedNoted = true;
      ledger.skipped.push({ id: 'guard:layout', mode, source: layoutGuard.source === 'flag' ? 'flag' : layoutGuard.source });
    };
    stepChecks.forEach((c: Check, i) => {
      const outcome = checkOutcomeOf(c, `step:${c.id ?? `check-${String(i + 1)}`}`, env);
      if (c.kind !== 'layout' && c.kind !== 'size') {
        explicit.push(outcome);
        return;
      }
      // The layout guard: `warn` reports a failing layout or size check and passes, `off` does not look (a step's, then the journey's setting).
      if (layoutGuard.mode === 'off') {
        noteSkipped('off');
        return;
      }
      if (layoutGuard.mode === 'warn') noteSkipped('warn');
      if (outcome.status === 'fail' && layoutGuard.mode === 'warn') {
        const text = plain(`${outcome.label}: ${outcome.actual ?? 'did not hold'}`, 400);
        ledger.warnings.push(text);
        explicit.push({ ...outcome, status: 'not-applicable', warning: true, actual: text });
        return;
      }
      if (outcome.status === 'not-applicable') ledger.warnings.push(plain(`${outcome.label} was not checked: ${outcome.actual ?? 'the page was not measured'}`, 400));
      explicit.push(outcome);
    });
  }
  // Never a matter of the step's guard modes: a read-only browser that may have changed something is no read-only browser.
  for (const words of watch.gaps) diffs.push(uiMismatch('read_only', words, 'a browser that changes nothing'));
  if (after.snapshot.covered !== undefined) {
    ledger.warnings.push(`A dialog covers the page. ${after.snapshot.covered === 'read' ? 'The text and elements behind it were read too, though a person can’t see or reach all of them' : 'What is behind it could not be read, so a check that a text is there, or is not, saw only the dialog'}`);
  }
  const checks = [...ledger.checks, ...explicit];
  // Which branch of each `any` (or `anyOf`) held, by where it was: the wait, or the check's id (item 8b). A later `matched` condition tests it.
  const matched: MatchedBranch[] = explicit
    .filter((c) => c.status === 'pass' && c.branch !== undefined)
    .map((c) => ({ in: c.id.replace(/^step:/, ''), branch: c.branch!.index, of: c.branch!.of, label: c.branch!.label }));

  const failures = [...diffs.map((d) => d.message), ...checks.filter((c) => c.status === 'fail').map(failureMessage)];
  const status: StepOutcome['status'] = failures.length > 0 ? 'fail' : 'pass';

  // ---- recording ----
  let acted: RecordInfo['acted'];
  if (acting.acted && acting.acted.name !== undefined) {
    const pool = acting.dateField ? dateFieldElements(before.snapshot) : identify(before.snapshot.elements);
    acted = { el: acting.acted, exact: pool.filter((e) => e.name === acting.acted!.name) };
  }

  return {
    status,
    ...(failures[0] !== undefined ? { reason: failures[0] } : {}),
    // The words of a refused sensitive step never include its payload (a raw command and a single key carry it in the description).
    action: sensitive ? describeAction({ ...resolved, event: { ...resolved.event, payload: HIDDEN } }) : action,
    // What was refused is never echoed: the payload of a sensitive field becomes [hidden] everywhere it could be stored.
    event: sensitive ? { ...acting.event, payload: HIDDEN } : acting.event,
    ...(acting.target ? { target: acting.target } : {}),
    before, after, changes: summary, checks,
    ...(observation ? { observation } : {}),
    writes, diffs,
    recordable: recordableOf(sensitive ? { ...step, event: { ...step.event, payload: HIDDEN } } : step, ctx, { acted, selectorConverted }),
    timing: { actMs, waitMs, totalMs: opts.now() - t0, ...(readyMs > 0 ? { readyMs } : {}) },
    ...(hasResult ? { result } : {}),
    ...(ledger.warnings.length > 0 ? { warnings: ledger.warnings } : {}),
    ...(ledger.skipped.length > 0 ? { guardsSkipped: ledger.skipped } : {}),
    ...(readOnly ? { readOnly } : {}),
    ...(suggestion ? { suggestion } : {}),
    ...(matched.length > 0 ? { matched } : {}),
    ...(observation?.dialogs !== undefined && observation.dialogs.length > 0 ? { nativeDialogs: observation.dialogs } : {}),
  };
}
