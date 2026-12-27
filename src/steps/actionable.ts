import type { A11ySnapshot } from '../core/driver.js';
import type { Diff } from '../core/types.js';
import type { GuardSettings, JourneyStep } from '../control/types.js';
import type { PageState } from './types.js';
import { squashEqualNames } from '../control/near.js';
import { dateFieldElements, pickDateField, pickNamedElement } from '../screens/step-resolver.js';
import { identify, matchesRegion, type IdentifiedElement } from '../screens/identity.js';
import { locateAll, locateAllDateFields } from './locate.js';
import { DEFAULT_ACTION_TIMEOUT_MS, NEAR_GRACE_MS, TIE_GRACE_MS, type Sleep } from './wait.js';

// Actionability auto-wait. A step that clicks, types into, selects, checks or hovers an element first waits until that element
// resolves (the unique-target rules) and is enabled, the way a person waits for a button that has not come back yet. The first live
// staging acceptance run replayed a journey the author had passed: the app's assistant was still writing its welcome message, so the Send button was
// a Stop button, and the replay (which does not pause the way an author's looks do) failed. One executor runs sessions and runs, so
// this applies to both the same way. Long app work (an assistant's answer) still needs an explicit `wait`: this only covers "present and enabled".

/** The actions that act on an element and so wait for it. `press`, `scroll`, `navigate`, `back`, `forward`, `wait`, `script` and `raw` have no target to wait for. */
export const ACTIONABLE_KINDS: ReadonlySet<string> = new Set(['click', 'hover', 'fill', 'type', 'select', 'check', 'uncheck', 'setDate']);

/** How long a step waits: the step's own `guards.actionTimeoutMs`, else the session's or journey's, else the engine's default (10 s). 0 acts at once. */
export function actionTimeoutOf(step: Pick<JourneyStep, 'guards'>, context: GuardSettings | undefined, fallback: number = DEFAULT_ACTION_TIMEOUT_MS): number {
  return step.guards?.actionTimeoutMs ?? context?.actionTimeoutMs ?? fallback;
}

export type NotReady =
  /** No element by that name (and locator) is on the page. `near` is set when the page has a name that is nearly it, so waiting is unlikely to help: only a name that reads exactly like the target once case, punctuation and arrows are set aside counts (item 8a). */
  | { kind: 'absent'; diff: Diff; near?: true }
  /** The name is on more than one element and nothing picks one. */
  | { kind: 'tie'; diff: Diff }
  /** One element, and it is disabled. */
  | { kind: 'disabled'; el: IdentifiedElement; diff?: undefined };

export type Readiness = { ready: true } | ({ ready: false } & NotReady);

/** Is the step's target there, unique and enabled on this page? Pure: the same rules `resolveStep` applies, plus the disabled state. */
export function readiness(step: JourneyStep, snapshot: A11ySnapshot): Readiness {
  const name = step.targetName;
  const kind = step.event.kind;
  if (name === undefined || (kind !== 'setDate' && step.event.target !== undefined)) return { ready: true };
  if (kind === 'setDate') {
    const picked = pickDateField(name, step.locator, snapshot);
    if (picked.ok) return { ready: true }; // a date field shows no disabled state
    return { ready: false, kind: locateAllDateFields(snapshot, name, step.locator).length > 1 ? 'tie' : 'absent', diff: picked.diff };
  }
  const picked = pickNamedElement(name, step.locator, snapshot);
  if (!picked.ok) {
    const tie = locateAll(snapshot, name, step.locator).length > 1;
    const near = !tie && locateAll(snapshot, name).length === 0 && squashEqualNames(name, snapshot.elements.map((e) => e.name).filter((n): n is string => n !== undefined)).length > 0;
    return { ready: false, kind: tie ? 'tie' : 'absent', diff: picked.diff, ...(near ? { near: true as const } : {}) };
  }
  // A hover only needs the target to be there: people hover a disabled control to read its tooltip.
  if (kind !== 'hover' && (picked.el.states ?? []).includes('disabled')) return { ready: false, kind: 'disabled', el: picked.el };
  return { ready: true };
}

const ROLES: Record<string, string[]> = {
  click: ['button', 'link'], hover: ['button', 'link'],
  fill: ['textbox', 'searchbox', 'combobox'], type: ['textbox', 'searchbox', 'combobox'],
  select: ['combobox', 'listbox'], check: ['checkbox', 'radio', 'switch'], uncheck: ['checkbox', 'radio', 'switch'],
};
const PAGE_FRAME = new Set(['banner', 'navigation', 'contentinfo', 'complementary']);
const SHOWN = 6;

/** What the page has where the target should be: the elements the action could have meant, content before page chrome, so "Stop" shows where "Send" was. */
export function seenInstead(step: JourneyStep, snapshot: A11ySnapshot): string {
  const kind = step.event.kind;
  if (kind === 'setDate') {
    const fields = dateFieldElements(snapshot).map((e) => e.identity);
    return fields.length > 0 ? `the page has ${fields.slice(0, SHOWN).join(', ')}` : 'the page has no date or time fields';
  }
  const roles = step.locator?.role !== undefined ? [step.locator.role] : ROLES[kind] ?? [];
  let els = identify(snapshot.elements).filter((e) => (roles.length === 0 || roles.includes(e.role)) && (e.name ?? '') !== '');
  const region = step.locator?.region;
  if (region !== undefined) els = els.filter((e) => matchesRegion(e.region, region));
  els = [...els].sort((a, b) => Number((a.region ?? []).some((l) => PAGE_FRAME.has(l.role))) - Number((b.region ?? []).some((l) => PAGE_FRAME.has(l.role))));
  if (els.length === 0) return `the page has no ${roles.length > 0 ? roles.join(' or ') : 'element'} to act on${region !== undefined ? ' there' : ''}`;
  const shown = els.slice(0, SHOWN).map((e) => e.identity);
  return `the page has ${shown.join(', ')}${els.length > SHOWN ? ` and ${String(els.length - SHOWN)} more` : ''}`;
}

/** `10 s`, `1.5 s`: how long a step waited, in words. */
const seconds = (ms: number): string => `${String(Math.round(ms / 100) / 10)} s`;

const VERB: Record<string, string> = { click: 'clicked', hover: 'hovered', fill: 'filled', type: 'typed into', select: 'selected from', check: 'checked', uncheck: 'unchecked', setDate: 'set' };

/** The failure a step reports when its target never became ready. It names the wait and what the page showed instead. */
export function notReadyDiff(step: JourneyStep, state: PageState, why: NotReady, waitedMs: number): Diff {
  const name = step.targetName ?? '';
  if (why.kind === 'disabled') {
    const el = why.el;
    return {
      kind: 'ui-mismatch', expected: `${el.role} "${name}" enabled`, actual: `${el.identity} is disabled`, element: el.identity,
      message: `step target "${name}" (${el.identity}) stayed disabled for ${seconds(waitedMs)}, so it was not ${VERB[step.event.kind] ?? 'used'}`,
    };
  }
  if (why.kind === 'tie') return { ...why.diff, message: `${why.diff.message} (waited ${seconds(waitedMs)} for it to settle to one element)` };
  return { ...why.diff, message: `${why.diff.message} (waited ${seconds(waitedMs)} for it to appear; ${seenInstead(step, state.snapshot)})` };
}

export interface ActionableResult {
  /** The page as the step will act on it (the last read). */
  state: PageState;
  waitedMs: number;
  /** Set when the target never became ready: the failure to report, and which way it was not ready. */
  failure?: { kind: NotReady['kind']; diff: Diff };
}

/**
 * Poll the page until the step's target is ready, `timeoutMs` have passed, the step's `deadline` is reached or the signal aborts.
 * Looks first without waiting, so a target that is ready costs nothing. A tie is only given a short grace (`TIE_GRACE_MS`): it is
 * almost always a step that needs a locator, and the answer should not take ten seconds.
 */
export async function awaitActionable(args: {
  step: JourneyStep;
  state: PageState;
  read: () => Promise<PageState>;
  timeoutMs: number;
  deadline: number;
  pollMs: number;
  now: () => number;
  sleep: Sleep;
  signal?: AbortSignal | undefined;
}): Promise<ActionableResult> {
  const start = args.now();
  const hardEnd = Math.min(start + args.timeoutMs, args.deadline);
  let state = args.state;
  for (;;) {
    const rd = readiness(args.step, state.snapshot);
    const waitedMs = args.now() - start;
    if (rd.ready) return { state, waitedMs };
    // A tie (a step that needs a locator) and a name that is only nearly right (the page has a name that reads almost like it) are given a short grace, not the
    // step's whole wait: neither is likely to change, and the answer ("did you mean ...") should not take ninety seconds (item 8a).
    const end = rd.kind === 'tie' ? Math.min(hardEnd, start + TIE_GRACE_MS) : rd.kind === 'absent' && rd.near === true ? Math.min(hardEnd, start + NEAR_GRACE_MS) : hardEnd;
    const left = end - args.now();
    if (left <= 0 || args.signal?.aborted === true) return { state, waitedMs, failure: { kind: rd.kind, diff: notReadyDiff(args.step, state, rd, waitedMs) } };
    await args.sleep(Math.min(args.pollMs, left), args.signal);
    state = await args.read();
  }
}
