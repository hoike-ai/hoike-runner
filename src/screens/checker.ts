import type { ScreenCheckOutcome } from '../contract/result.js';
import { describeInvariant, FORM_NOT_SET_UP, NAV_NOT_SET_UP } from '../core/describe-check.js';
import type { A11ySnapshot } from '../core/driver.js';
import type { InvariantRegistry } from '../core/invariants.js';
import type { InvariantRef } from '../core/types.js';
import { identify } from './identity.js';

/** What a person set up to be checked on a screen. The other two checks need nothing. */
export interface ScreenCheckConfig {
  navHasNames?: { names: string[] };
  formHasControls?: { roles: string[] };
}

function invariantResult(invariants: InvariantRegistry, ref: InvariantRef, snap: A11ySnapshot): ScreenCheckOutcome {
  const diffs = invariants.run([ref], snap);
  // A check that found an element says so in `actual` (the error surface); one that found something missing names no element.
  const at = (diffs[0]?.actual as { ref?: unknown } | null | undefined)?.ref;
  const element = typeof at === 'string' ? identify(snap.elements).find((e) => e.ref === at)?.identity : undefined;
  return {
    checkId: ref.id,
    status: diffs.length === 0 ? 'pass' : 'fail',
    description: describeInvariant(ref),
    diffs,
    ...(element !== undefined ? { element } : {}),
  };
}

const notSetUp = (checkId: string, description: string): ScreenCheckOutcome => ({ checkId, status: 'pass', note: 'not configured', description, diffs: [] });

/** The four standard checks of the screen a journey step landed on. They read the page as it was seen and touch nothing. */
export function checkScreen(invariants: InvariantRegistry, snapshot: A11ySnapshot, config: ScreenCheckConfig): ScreenCheckOutcome[] {
  const names = config.navHasNames?.names ?? [];
  const roles = config.formHasControls?.roles ?? [];
  return [
    invariantResult(invariants, { id: 'core/has-url' }, snapshot),
    invariantResult(invariants, { id: 'ui/no-error-surface' }, snapshot),
    names.length > 0 ? invariantResult(invariants, { id: 'ui/nav-has-names', args: { names } }, snapshot) : notSetUp('ui/nav-has-names', NAV_NOT_SET_UP),
    roles.length > 0 ? invariantResult(invariants, { id: 'ui/form-has-controls', args: { roles } }, snapshot) : notSetUp('ui/form-has-controls', FORM_NOT_SET_UP),
  ];
}
