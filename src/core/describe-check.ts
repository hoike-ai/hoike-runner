import type { InvariantRef } from './types.js';
import type { JourneyStep } from '../control/types.js';
import { describeAction } from '../screens/step-resolver.js';
import { describeConditionClause } from '../steps/describe-condition.js';

/**
 * Plain-words descriptions of what a check or a step asserts. Pure, no I/O.
 *
 * The engine records these with the step's results at run time, because only the engine knows the
 * arguments as they were when the check ran (what is set up for a screen changes afterwards).
 * The dashboard renders what was stored.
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

/** What a journey step does and where it should land. `screenName` is the expected screen's name when known. */
export function describeStep(step: JourneyStep, screenName?: string): string {
  let out = describeAction(step);
  if (step.when !== undefined) out = `If ${describeConditionClause(step.when.if)}: ${lowerFirst(out)}`;
  if (step.wait !== undefined) out += `, then waits until ${describeConditionClause(step.wait.for)}`;
  if (step.expectedScreenId !== undefined) out += `, landing on screen ${screenName ?? step.expectedScreenId}`;
  if (step.expectedSig !== undefined) out += ', matching its recorded look';
  return out;
}
