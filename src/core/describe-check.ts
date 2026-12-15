import type { InvariantRef, RowMatcher, RunnableTest } from './types.js';
import type { JourneyStep } from '../control/types.js';
import { describeAction } from '../screens/step-resolver.js';
import { describeConditionClause } from '../steps/describe-condition.js';

/**
 * Plain-words descriptions of what a check, a test or a step asserts. Pure, no I/O.
 *
 * The engine records these on the transcript at run time, because only the engine knows the
 * arguments as they were when the check ran (screen check config and a test's spec both change
 * afterwards). The dashboard renders what was stored.
 */

const MAX_NAMES = 6;

/** `a`, `a and b`, `a, b and c`. */
export function joinPlain(items: readonly string[]): string {
  if (items.length <= 1) return items[0] ?? '';
  return `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]!}`;
}

function strings(v: unknown): string[] {
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
}

function withArticle(word: string): string {
  return /^[aeiou]/i.test(word) ? `an ${word}` : `a ${word}`;
}

/** Names as `"A", "B" and "C"`: at most six, then `and N more`. */
function quotedNames(names: readonly string[]): string {
  const shown = names.slice(0, MAX_NAMES).map((n) => `"${n}"`);
  const rest = names.length - shown.length;
  return rest > 0 ? `${shown.join(', ')} and ${String(rest)} more` : joinPlain(shown);
}

export const NAV_NOT_SET_UP = 'Navigation check: not set up';
export const FORM_NOT_SET_UP = 'Form check: not set up';

/** What a standard invariant checks, given its configured args. */
export function describeInvariant(ref: InvariantRef): string {
  switch (ref.id) {
    case 'core/has-url':
      return 'The page has an address';
    case 'ui/no-error-surface':
      return 'No error message is shown';
    case 'ui/nav-has-names': {
      const names = strings(ref.args?.['names']);
      return names.length > 0 ? `Shows ${quotedNames(names)}` : NAV_NOT_SET_UP;
    }
    case 'ui/form-has-controls': {
      const roles = strings(ref.args?.['roles']);
      return roles.length > 0 ? `Has ${joinPlain(roles.map(withArticle))}` : FORM_NOT_SET_UP;
    }
    default:
      return `Check ${ref.id}`;
  }
}

function lowerFirst(s: string): string {
  return s.length > 0 ? s[0]!.toLowerCase() + s.slice(1) : s;
}

/** A `role:name` ref reads as the named control (`the "Sign in" button`); anything else stays as written. */
function targetOf(e: RunnableTest['event']): string {
  if (!e.target) return '';
  const rn = /^([a-z]+):(.+)$/.exec(e.target.ref);
  return rn ? ` the "${rn[2]!}" ${rn[1]!}` : ` ${e.target.ref}`;
}

function when(e: RunnableTest['event']): string {
  const target = targetOf(e);
  const payload = typeof e.payload === 'string' || typeof e.payload === 'number' ? String(e.payload) : '';
  switch (e.kind) {
    case 'navigate':
      return `Going to ${payload}`;
    case 'click':
      return `Clicking${target}`;
    case 'hover':
      return `Hovering${target}`;
    case 'type':
    case 'fill':
      return `Typing into${target}`;
    case 'select':
      return `Selecting${target}`;
    case 'press':
    case 'key':
      return `Pressing ${payload}`.trim();
    case 'scroll':
      return 'Scrolling';
    case 'back':
      return 'Going back';
    case 'forward':
      return 'Going forward';
    default:
      return e.kind;
  }
}

function rows(n: number): string {
  return `${String(n)} ${n === 1 ? 'row' : 'rows'}`;
}

function matcherSentence(table: string, m: RowMatcher): string {
  if (m.exactly !== undefined) return `table ${table} has exactly ${rows(m.exactly)}`;
  if (m.atLeast !== undefined) return `table ${table} has at least ${rows(m.atLeast)}`;
  return `table ${table} has rows with the expected values`;
}

/** The "then" half of a test: everything its outcome asserts, in plain words. */
function outcomeParts(t: RunnableTest, envId?: string): string[] {
  const out: string[] = [];
  const ui = t.outcome.ui;
  const pinned = envId !== undefined ? ui?.pins?.[envId] : undefined;
  if (pinned !== undefined || ui?.nextSig !== undefined) out.push('the screen matches its recorded look');
  for (const [table, m] of Object.entries(t.outcome.data?.rows ?? {})) {
    for (const one of Array.isArray(m) ? m : [m]) out.push(matcherSentence(table, one));
  }
  for (const ev of t.outcome.emitted ?? []) out.push(`the event "${ev.name}" is emitted`);
  for (const inv of t.outcome.invariants) out.push(lowerFirst(describeInvariant(inv)));
  return out;
}

/**
 * One sentence, *when then then*: `Going to /pricing, then the screen matches its recorded look and
 * no error message is shown`. A test that starts from a recorded screen says so first.
 */
export function describeTest(t: RunnableTest, envId?: string): string {
  const trigger = when(t.event);
  const parts = outcomeParts(t, envId);
  const core = parts.length > 0 ? `${trigger}, then ${joinPlain(parts)}` : trigger;
  return t.pre.ui.value !== '' ? `Starting from its recorded screen, ${lowerFirst(core)}` : core;
}

/** What a journey step does and where it should land. `screenName` is the expected screen's name when known. */
export function describeStep(step: JourneyStep, screenName?: string): string {
  let out = describeAction(step);
  if (step.when !== undefined) out = `If ${describeConditionClause(step.when.if)}: ${lowerFirst(out)}`;
  if (step.wait !== undefined) out += `, then waits until ${describeConditionClause(step.wait.for)}`;
  if (step.expectedScreenId !== undefined) out += `, landing on screen ${screenName ?? step.expectedScreenId}`;
  if (step.expectedSig !== undefined) out += ', matching its recorded look';
  return out;
}
