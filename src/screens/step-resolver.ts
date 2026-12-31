import type { A11ySnapshot, DateField } from '../core/driver.js';
import type { Diff, EngineEvent } from '../core/types.js';
import type { JourneyStep, TargetLocator } from '../control/types.js';
import { inboxWantIn } from '../control/step-schema.js';
import { nearNames, sameName } from '../control/near.js';
import { isAllowedUrl } from '../net/origin.js';
import { withoutQuery } from '../net/refused-address.js';
import { candidateOf, identify, matchesRegion, regionLabel, targetOf, type Candidate, type IdentifiedElement, type ResolvedTarget } from './identity.js';

export type ResolvedStep =
  | { ok: true; event: EngineEvent; target?: ResolvedTarget; /** A `setDate` step: the date field its target label meant. */ dateField?: DateField }
  | { ok: false; diff: Diff };

const ROLE_PREFERENCE = ['link', 'button'] as const;

function stepFailure(message: string, expected: unknown, actual: unknown, candidates?: Candidate[]): { ok: false; diff: Diff } {
  return { ok: false, diff: { kind: 'ui-mismatch', expected, actual, message, ...(candidates !== undefined ? { candidates } : {}) } };
}

const list = (els: IdentifiedElement[]): string => els.map((e) => e.identity).join('; ');
const plural = (els: IdentifiedElement[]): string => (new Set(els.map((e) => e.role)).size === 1 ? `${els[0]!.role}s` : 'elements');

export type Narrowed = { ok: true; el: IdentifiedElement } | { ok: false; message: string; actual: IdentifiedElement[] };

/**
 * The locator rules over the exact-name matches `exact` (document order): role (else the link > button
 * tier), then region, then ordinal. Pure, shared with the fix-op guard, which proves a proposed locator
 * against a failed run's recorded candidates. Never picks "the first": a tie without an ordinal is a failure.
 */
export function narrowTargets(name: string, exact: IdentifiedElement[], loc: TargetLocator | undefined): Narrowed {
  const fail = (message: string, actual: IdentifiedElement[]): Narrowed => ({ ok: false, message, actual });

  let pool: IdentifiedElement[];
  if (loc?.role !== undefined) {
    pool = exact.filter((e) => e.role === loc.role);
    if (pool.length === 0) return fail(`step target "${name}" has no ${loc.role} on the page; it is: ${list(exact)}`, exact);
  } else {
    pool = ROLE_PREFERENCE.map((r) => exact.filter((e) => e.role === r)).find((t) => t.length > 0) ?? exact;
  }

  if (loc?.region !== undefined) {
    const inRegion = pool.filter((e) => matchesRegion(e.region, loc.region!));
    if (inRegion.length === 0) {
      return fail(`step target "${name}" is not in ${regionLabel(loc.region)}; it is in: ${pool.map((e) => regionLabel(e.region)).join('; ')}`, pool);
    }
    pool = inRegion;
  }

  if (pool.length === 1) {
    if (loc?.ordinal !== undefined && loc.ordinal !== 1) return fail(`step target "${name}" has only 1 match (${pool[0]!.identity}), so ordinal ${String(loc.ordinal)} does not exist`, pool);
    return { ok: true, el: pool[0]! };
  }
  if (loc?.ordinal !== undefined) {
    if (loc.ordinal > pool.length) return fail(`step target "${name}" has only ${String(pool.length)} matches${loc.region ? ` in ${regionLabel(loc.region)}` : ''}, so ordinal ${String(loc.ordinal)} does not exist: ${list(pool)}`, pool);
    return { ok: true, el: pool[loc.ordinal - 1]! };
  }
  const how = pool.every((e) => e.ordinal !== undefined)
    ? `Give the step a locator ordinal (1 to ${String(pool.length)}) to pick one.`
    : 'Give the step a locator region (or an ordinal) to pick one.';
  return fail(`step target "${name}" matches ${String(pool.length)} ${plural(pool)}: ${list(pool)}. ${how}`, pool);
}

/**
 * Pick the element a `targetName` (+ optional locator) means from a snapshot, or fail with the distinct candidates.
 * Shared by steps, by `element` and `value` conditions, and by recording's minimal-locator proof.
 */
export function pickNamedElement(name: string, locator: TargetLocator | undefined, pre: A11ySnapshot): { ok: true; el: IdentifiedElement } | { ok: false; diff: Diff } {
  const exact = identify(pre.elements).filter((e) => sameName(e.name, name));
  if (exact.length === 0) {
    const names = pre.elements.map((e) => e.name).filter((n): n is string => n !== undefined);
    // The same words with another case, spacing, punctuation or an arrow ("Plan with Echo" for "Plan with Echo →") are named, so the
    // agent changes the name instead of looking again. Names are exact: it is never guessed.
    const near = nearNames(name, names);
    return {
      ok: false,
      diff: stepFailure(`step target "${name}" was not found on the page${near.length > 0 ? `; did you mean ${near.map((n) => `"${n}"`).join(' or ')}? Names are matched exactly` : ''}`, name, names).diff,
    };
  }
  const r = narrowTargets(name, exact, locator);
  if (r.ok) return r;
  return { ok: false, diff: stepFailure(r.message, name, r.actual.map((e) => e.identity), exact.map(candidateOf)).diff };
}

/** The date, time and date-time fields of a snapshot as pseudo-elements (role = the field's kind), so identity and locators work on them. */
export function dateFieldElements(snapshot: A11ySnapshot): Array<IdentifiedElement & { field: DateField }> {
  const fields = snapshot.dateFields ?? [];
  const els = identify(fields.map((f) => ({ ref: f.segments[0]?.ref ?? '', role: f.kind, name: f.name, region: f.region })));
  return els.map((e, i) => ({ ...e, field: fields[i]! }));
}

/** Pick the date field a `setDate` step's `targetName` (the field's label) + optional locator means. */
export function pickDateField(name: string, locator: TargetLocator | undefined, snapshot: A11ySnapshot): { ok: true; el: IdentifiedElement; field: DateField } | { ok: false; diff: Diff } {
  const all = dateFieldElements(snapshot);
  const exact = all.filter((e) => sameName(e.name, name));
  if (exact.length === 0) {
    const have = all.map((e) => `"${e.name ?? ''}" (${e.role})`);
    return { ok: false, diff: stepFailure(`step target "${name}" is not a date field on the page${have.length > 0 ? `; the date fields are: ${have.join(', ')}` : '; the page has no date or time fields'}`, name, have).diff };
  }
  const r = narrowTargets(name, exact, locator);
  if (!r.ok) return { ok: false, diff: stepFailure(r.message, name, r.actual.map((e) => e.identity), exact.map(candidateOf)).diff };
  const field = exact.find((e) => e.ref === r.el.ref)!.field;
  return { ok: true, el: r.el, field };
}

/**
 * Resolve a journey step into a dispatchable event. Pure.
 *  - `targetName` -> an element ref from the pre-step snapshot: exact accessible-name match, narrowed by the
 *    link > button > any role preference (or `locator.role`), then `locator.region`, then `locator.ordinal`.
 *    A missing, ambiguous or out-of-range match fails the step, listing the candidates by identity.
 *  - a relative `navigate` payload is resolved against the environment's base URL.
 *  - when `allowedOrigins` is given (live runs), a navigate target must end up on one of those origins:
 *    production, internal addresses, protocol-relative and non-http targets fail the step. Where a mail's link leads is known only to the browser's own wall, which holds it to the same.
 * A step that already carries a `target` ref and no `targetName` passes through unchanged.
 */
export function resolveStep(step: JourneyStep, pre: A11ySnapshot, baseUrl?: string, allowedOrigins?: readonly string[]): ResolvedStep {
  let event: EngineEvent = step.event;
  let target: ResolvedTarget | undefined;

  let dateField: DateField | undefined;
  if (event.kind === 'setDate') {
    if (step.targetName === undefined) return stepFailure("a setDate step needs a targetName: the date field's label", 'a targetName', 'none');
    const picked = pickDateField(step.targetName, step.locator, pre);
    if (!picked.ok) return { ok: false, diff: picked.diff };
    event = { ...event, target: { ref: picked.el.ref } };
    target = targetOf(picked.el);
    dateField = picked.field;
  } else if (step.targetName !== undefined && step.event.target === undefined) {
    const picked = pickNamedElement(step.targetName, step.locator, pre);
    if (!picked.ok) return { ok: false, diff: picked.diff };
    event = { ...event, target: { ref: picked.el.ref } };
    target = targetOf(picked.el);
  } else if (event.target !== undefined) {
    const el = identify(pre.elements).find((e) => e.ref === event.target!.ref);
    if (el) target = targetOf(el);
  }

  if (event.kind === 'navigate' && typeof event.payload === 'string' && event.payload.startsWith('/')) {
    if (baseUrl !== undefined && baseUrl !== '') {
      try {
        event = { ...event, payload: new URL(event.payload, baseUrl).toString() };
      } catch {
        return stepFailure(`cannot resolve "${event.payload}" against base url "${baseUrl}"`, baseUrl, event.payload);
      }
    }
  }

  if (allowedOrigins !== undefined && event.kind === 'navigate' && inboxWantIn(event) === undefined) {
    const target = typeof event.payload === 'string' ? event.payload : '';
    if (!isAllowedUrl(target, allowedOrigins)) {
      return stepFailure(`navigating to "${withoutQuery(target)}" is outside this environment, so the step was not performed`, [...allowedOrigins], withoutQuery(target));
    }
  }

  return { ok: true, event, ...(target !== undefined ? { target } : {}), ...(dateField !== undefined ? { dateField } : {}) };
}

/** Plain-words description of what a step does, e.g. `Click "Story"`, `Go to /pricing`, `Scroll down`. */
export function describeAction(step: JourneyStep): string {
  const e = step.event;
  const loc = step.locator;
  const where = loc ? `${loc.role !== undefined ? ` (${loc.role})` : ''}${loc.region !== undefined ? ` in ${regionLabel(loc.region)}` : ''}${loc.ordinal !== undefined ? ` #${String(loc.ordinal)}` : ''}` : '';
  const target = step.targetName !== undefined ? ` "${step.targetName}"${where}` : step.selector !== undefined ? ` ${step.selector.by} "${step.selector.value}"` : e.target ? ` ${e.target.ref}` : '';
  switch (e.kind) {
    case 'navigate':
      return `Go to ${String(e.payload ?? '')}`;
    case 'click':
      return `Click${target}`;
    case 'hover':
      return `Hover${target}`;
    case 'type':
    case 'fill':
      return `Type into${target}`;
    case 'select':
      return `Select${target}`;
    case 'press':
      return `Press ${String(e.payload ?? '')}`.trim();
    case 'scroll':
      return `Scroll ${String(e.payload ?? 'down')}`;
    case 'back':
      return 'Go back';
    case 'forward':
      return 'Go forward';
    case 'setDate':
      return `Set${target}${typeof e.payload === 'string' ? ` to ${e.payload}` : ''}`;
    case 'check':
      return `Check${target}`;
    case 'uncheck':
      return `Uncheck${target}`;
    case 'wait':
      return 'Wait';
    case 'script':
      return 'Run a page script';
    case 'raw':
      return Array.isArray(e.payload) ? `Run agent-browser ${e.payload.map(String).join(' ').slice(0, 120)}` : 'Run an agent-browser command';
    default:
      return e.kind;
  }
}
