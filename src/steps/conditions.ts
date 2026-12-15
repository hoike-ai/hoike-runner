import type { Check, Condition, NativeDialogRecord, Predicate } from '../control/types.js';
import type { A11ySnapshot, Landmark } from '../core/driver.js';
import { matchesRegion } from '../screens/identity.js';
import type { CheckOutcome, PageState } from './types.js';
import type { StepObservation } from '../replay/scrub.js';
import { scrubUrl } from '../replay/scrub.js';
import { describeCheck, describeCondition } from './describe-condition.js';
import { evaluateLoose } from './loose-text.js';
import { dateFieldEquals, dateFieldValue, DATE_FORMAT, segmentsText } from './date-value.js';
import { evaluateLayout, evaluateSize, type GeometryRead } from './layout.js';
import { locateAll, locateAllDateFields, locateDateField, locateOne } from './locate.js';
import { HIDDEN, collapse, dialogsOf, isSensitiveName, landmarkLabel, pathOfUrl, plain, trimSlash, valueOfElement } from './util.js';

// Conditions (live-authoring "Conditions"). Every condition is evaluated on one page state, and `request` on
// the step's observation. Pure and deterministic: no clock, no model (invariant 9).

export interface EvalEnv {
  state: PageState;
  observation?: StepObservation | undefined;
  /** Ids of the steps that ran, for `stepRan`. Absent means `stepRan` cannot be answered. */
  ranSteps?: ReadonlySet<string> | undefined;
  /** The native dialogs the page raised during the step, for `nativeDialog`. Absent means `nativeDialog` cannot be answered (the step engine has not wired it, or the browser could not report). */
  nativeDialogs?: ReadonlyArray<NativeDialogRecord> | undefined;
  /** The boxes and line counts the step's layout and size checks need, read in one page call (layout checks, LC-1). Absent when no check needed them. */
  geometry?: GeometryRead | undefined;
}

export interface PredicateResult {
  holds: boolean;
  /** What the condition asked for, in words. */
  expected: string;
  /** What the page showed, in words. */
  actual: string;
  /** The condition cannot be answered here (a `request` with no observation, `stepRan` with no run state). */
  notApplicable?: boolean;
  /** Item 8b: for an `any`, or a `textLoose` with `anyOf`, the first branch that held (1-based) and of how many, in words. */
  branch?: { index: number; of: number; label: string };
  /** The identity of the ONE element the condition resolved on this page. Absent when it resolved none, or several. */
  element?: string;
}

const result = (holds: boolean, expected: string, actual: string, notApplicable?: boolean, branch?: PredicateResult['branch']): PredicateResult => ({
  holds,
  expected: plain(expected),
  actual: plain(actual),
  ...(notApplicable === true ? { notApplicable } : {}),
  ...(branch !== undefined ? { branch } : {}),
});

// ---- url ----

/** A route pattern against an address path, segment by segment. `:name` and `*` match any one segment. */
export function routeMatches(pattern: string, path: string): boolean {
  const p = trimSlash(pattern.split('?')[0]!).split('/').filter((s, i) => i > 0 || s !== '');
  const a = trimSlash(path.split('?')[0]!).split('/').filter((s, i) => i > 0 || s !== '');
  if (p.length !== a.length) return false;
  return p.every((seg, i) => seg === a[i] || ((seg.startsWith(':') || seg === '*') && (a[i] ?? '') !== ''));
}

function urlHolds(c: Extract<Predicate, { kind: 'url' }>, state: PageState): PredicateResult {
  let u: URL | undefined;
  try {
    u = new URL(state.url);
  } catch {
    u = undefined;
  }
  const shown = scrubUrl(state.url);
  const path = u ? `${u.pathname}${u.search}` : pathOfUrl(state.url);
  if (c.is !== undefined) {
    const want = c.is;
    let holds: boolean;
    if (want.startsWith('/')) {
      holds = want.includes('?') ? trimSlash(path) === trimSlash(want) : trimSlash(u?.pathname ?? path.split('?')[0]!) === trimSlash(want);
    } else {
      try {
        const w = new URL(want);
        holds = u !== undefined && u.origin === w.origin && trimSlash(u.pathname) === trimSlash(w.pathname) && (w.search === '' || u.search === w.search);
      } catch {
        holds = false;
      }
    }
    return result(holds, `the address is ${want}`, shown);
  }
  if (c.pattern !== undefined) return result(routeMatches(c.pattern, u?.pathname ?? path), `the address matches ${c.pattern}`, shown);
  return result(state.url.includes(c.contains ?? '\u0000'), `the address contains "${c.contains ?? ''}"`, shown);
}

// ---- text ----

/**
 * The lines of every text field and editor in scope: its value, one line per line of the value. Page text leaves these out (what is
 * typed into a field is not the page's text), so a condition only reads them when it says `inFields`. A secret field is never read.
 */
function fieldLines(snapshot: A11ySnapshot, region: Landmark[] | undefined): string[] {
  const out: string[] = [];
  for (const e of snapshot.elements) {
    if ((e.role !== 'textbox' && e.role !== 'searchbox') || (region !== undefined && !matchesRegion(e.region, region))) continue;
    if (isSensitiveName(e.name) || e.value === undefined || e.value === HIDDEN) continue;
    out.push(...e.value.split(/\r?\n/).filter((l) => l.trim() !== ''));
  }
  return out;
}

/** The text lines and element names in scope of an optional region (and, with `inFields`, the text fields' lines). */
function textSources(snapshot: A11ySnapshot, region: Landmark[] | undefined, inFields = false): string[] {
  const lines = (snapshot.text ?? []).filter((l) => region === undefined || matchesRegion(l.region, region)).map((l) => l.text);
  const names = snapshot.elements.filter((e) => e.name !== undefined && e.name !== '' && (region === undefined || matchesRegion(e.region, region))).map((e) => e.name!);
  return [...lines, ...names, ...(inFields ? fieldLines(snapshot, region) : [])];
}

function textHolds(c: Extract<Predicate, { kind: 'text' }>, state: PageState): PredicateResult {
  const needle = collapse(c.contains);
  const sources = textSources(state.snapshot, c.region, c.inFields === true);
  const hit = sources.find((s) => collapse(s).includes(needle));
  const scope = `${c.region !== undefined ? ` in ${c.region.length === 0 ? 'page' : c.region.map(landmarkLabel).join(' > ')}` : ''}${c.inFields === true ? ' (fields included)' : ''}`;
  if (c.gone === true) {
    return result(hit === undefined, `"${c.contains}" is no longer shown${scope}`, hit === undefined ? 'not shown' : `still shown: "${collapse(hit).slice(0, 120)}"`);
  }
  return result(hit !== undefined, `the page shows "${c.contains}"${scope}`, hit !== undefined ? 'shown' : `not found among ${String(sources.length)} text lines and names`);
}

function looseHolds(c: Extract<Predicate, { kind: 'textLoose' }>, state: PageState): PredicateResult {
  const lines = [...(state.snapshot.text ?? []).filter((l) => c.region === undefined || matchesRegion(l.region, c.region)).map((l) => l.text), ...(c.inFields === true ? fieldLines(state.snapshot, c.region) : [])];
  const r = evaluateLoose(c, lines);
  return result(r.holds, `the text${c.inFields === true ? ' (fields included)' : ''} has ${r.expected}`, r.actual, undefined, r.holds ? r.branch : undefined);
}

// ---- element, value, dialog ----

/** The result, about that one element. */
const about = (element: { identity: string }, r: PredicateResult): PredicateResult => ({ ...r, element: element.identity });

function elementHolds(c: Extract<Predicate, { kind: 'element' }>, state: PageState): PredicateResult {
  const expected = `"${c.targetName}" is ${c.state}`;
  if (c.state === 'absent') {
    const found = locateAll(state.snapshot, c.targetName, c.locator);
    const all = [...found, ...locateAllDateFields(state.snapshot, c.targetName, c.locator)];
    const r = result(all.length === 0, expected, all.length === 0 ? 'not on the page' : `on the page: ${all.map((e) => e.identity).join('; ')}`);
    // One element of its own, and it is the thing that should not be there. Several, or a date field (a group with no element), are none.
    return found.length === 1 && all.length === 1 ? about(found[0]!, r) : r;
  }
  const found = locateOne(state.snapshot, c.targetName, c.locator);
  if (!found.ok) {
    // A date, time or date-time field is a group of segments with no element of its own.
    const date = locateDateField(state.snapshot, c.targetName, c.locator);
    if (!date.ok) return result(false, expected, found.message);
    if (c.state === 'present' || c.state === 'enabled') return result(true, expected, c.state === 'present' ? 'on the page' : 'enabled (a date field shows no disabled state)');
    return result(false, expected, `"${c.targetName}" is a ${date.el.role} field: it has no ${c.state} state`);
  }
  return about(found.el, stateHolds(c.state, found.el.states ?? [], expected));
}

function stateHolds(state: Exclude<Extract<Predicate, { kind: 'element' }>['state'], 'absent'>, states: readonly string[], expected: string): PredicateResult {
  const has = (s: string): boolean => states.includes(s);
  switch (state) {
    case 'present':
      return result(true, expected, 'on the page');
    case 'enabled':
      return result(!has('disabled'), expected, has('disabled') ? 'disabled' : 'enabled');
    case 'disabled':
      return result(has('disabled'), expected, has('disabled') ? 'disabled' : 'enabled');
    case 'checked':
      return result(has('checked'), expected, has('checked') ? 'checked' : 'unchecked');
    case 'unchecked':
      return result(!has('checked'), expected, has('checked') ? 'checked' : 'unchecked');
    case 'expanded':
      return result(has('expanded'), expected, has('expanded') ? 'expanded' : 'collapsed');
    case 'collapsed':
      return result(!has('expanded'), expected, has('expanded') ? 'expanded' : 'collapsed');
  }
}

function valueHolds(c: Extract<Predicate, { kind: 'value' }>, state: PageState): PredicateResult {
  const want = c.equals ?? c.contains ?? '';
  const expected = `the field "${c.targetName}" ${c.equals !== undefined ? 'equals' : 'contains'} "${want}"`;
  const found = locateOne(state.snapshot, c.targetName, c.locator);
  if (!found.ok) {
    // A date, time or date-time field: read as the value setDate takes.
    const date = locateDateField(state.snapshot, c.targetName, c.locator);
    if (!date.ok) return result(false, expected, found.message);
    const have = dateFieldValue(date.field);
    if (have === undefined) return result(false, expected, date.field.segments.every((s) => s.value === '') ? `(empty; set it with setDate ${DATE_FORMAT[date.field.kind]})` : `not fully set: ${segmentsText(date.field)}`);
    const holds = c.equals !== undefined ? dateFieldEquals(date.field, c.equals) : have.includes(collapse(c.contains ?? ''));
    return result(holds, expected, `"${have}"`);
  }
  if (isSensitiveName(found.el.name) || isSensitiveName(c.targetName)) {
    return about(found.el, result(false, `the field "${c.targetName}" ${c.equals !== undefined ? 'equals' : 'contains'} ${HIDDEN}`, `${HIDDEN} (the value of a sensitive field is never read)`));
  }
  const value = collapse(valueOfElement(found.el) ?? '');
  const holds = c.equals !== undefined ? value === collapse(c.equals) : value.includes(collapse(c.contains ?? ''));
  return about(found.el, result(holds, expected, value === '' ? '(empty)' : `"${value}"`));
}

function dialogHolds(c: Extract<Predicate, { kind: 'dialog' }>, state: PageState): PredicateResult {
  const dialogs = dialogsOf(state.snapshot);
  const matching = c.name !== undefined ? dialogs.filter((d) => (d.name ?? '').trim() === c.name!.trim()) : dialogs;
  const open = matching.length > 0;
  const expected = `${c.name !== undefined ? `the dialog "${c.name}"` : 'a dialog'} is ${c.state}`;
  const actual = dialogs.length === 0 ? 'no dialog is open' : `open: ${dialogs.map(landmarkLabel).join(', ')}`;
  return result(c.state === 'open' ? open : !open, expected, actual);
}

// ---- request ----

/** An origin-relative glob: `*` matches within one path segment, `**` across segments. */
export function globMatches(glob: string, path: string): boolean {
  const g = (glob.split('?')[0] ?? '').replace(/\/$/, '') || '/';
  const body = g
    .replace(/[.+^$(){}|[\]\\]/g, '\\$&')
    .replace(/\*\*/g, '\u0001')
    .replace(/\*/g, '[^/]*')
    .replace(/\u0001/g, '.*');
  const p = (path.split('?')[0] ?? '').replace(/\/$/, '') || '/';
  return new RegExp(`^${body}$`).test(p);
}

function requestHolds(c: Extract<Predicate, { kind: 'request' }>, observation: StepObservation | undefined): PredicateResult {
  const expected = `${c.outcome === 'none' ? 'no ' : 'a '}${c.method !== undefined ? `${c.method.toUpperCase()} ` : ''}request to ${c.path}${c.outcome === 'none' ? '' : c.outcome === 'ok' ? ' succeeded' : ' failed'}`;
  if (observation === undefined) return result(false, expected, 'the step was not observed (the browser gives no network record)', true);
  const matches = observation.network.filter((r) => (c.method === undefined || r.method.toUpperCase() === c.method.toUpperCase()) && globMatches(c.path, pathOfUrl(r.url).split('?')[0]!));
  const summary = matches.length === 0 ? 'no matching request' : matches.slice(0, 5).map((r) => `${r.method} ${pathOfUrl(r.url).split('?')[0]!} ${r.status !== undefined ? String(r.status) : 'failed'}`).join('; ');
  if (c.outcome === 'none') return result(matches.length === 0, expected, summary);
  if (c.outcome === 'failed') return result(matches.some((r) => r.failed), expected, summary);
  return result(matches.some((r) => !r.failed), expected, summary);
}

// ---- nativeDialog ----

function nativeDialogHolds(c: Extract<Predicate, { kind: 'nativeDialog' }>, dialogs: ReadonlyArray<NativeDialogRecord> | undefined): PredicateResult {
  const want = c.seen !== false;
  const what = `${c.type !== undefined ? `${/^[aeiou]/.test(c.type) ? 'an' : 'a'} ${c.type}` : 'a native'} dialog${c.contains !== undefined ? ` that says "${c.contains}"` : ''}`;
  const expected = want ? `the page raised ${what}` : `the page raised no ${what.replace(/^an? /, '')}`;
  if (dialogs === undefined) return result(false, expected, 'the step\'s native dialogs are not known here', true);
  const needle = c.contains !== undefined ? collapse(c.contains) : undefined;
  const hits = dialogs.filter((d) => (c.type === undefined || d.type === c.type) && (needle === undefined || collapse(d.message).includes(needle)));
  const seen = hits.length > 0;
  const actual = dialogs.length === 0 ? 'no native dialog was raised' : `raised: ${dialogs.map((d) => `${d.type}${d.message !== '' ? ` "${collapse(d.message).slice(0, 80)}"` : ''}`).join('; ')}`;
  return result(seen === want, expected, actual);
}

// ---- dispatch ----

function stepRanHolds(c: Extract<Predicate, { kind: 'stepRan' }>, ran: ReadonlySet<string> | undefined): PredicateResult {
  const want = c.ran !== false;
  const expected = `step ${c.stepId} ${want ? 'ran' : 'did not run'}`;
  if (ran === undefined) return result(false, expected, 'no steps have run here', true);
  const did = ran.has(c.stepId);
  return result(did === want, expected, did ? 'it ran' : 'it did not run (or was skipped)');
}

/** The key a step's matched branch is remembered under in the set of steps that ran, so `matched` can answer later: `<step>#<wait or check id>#<branch>`. */
export const matchedKey = (stepId: string, where: string, branch: number): string => `${stepId}#${where}#${String(branch)}`;

function matchedHolds(c: Extract<Predicate, { kind: 'matched' }>, ran: ReadonlySet<string> | undefined): PredicateResult {
  const where = c.in ?? 'wait';
  const expected = `the ${where === 'wait' ? 'wait' : `check ${where}`} of step ${c.stepId} matched branch ${String(c.branch)}`;
  if (ran === undefined) return result(false, expected, 'no steps have run here', true);
  if (ran.has(matchedKey(c.stepId, where, c.branch))) return result(true, expected, `it matched branch ${String(c.branch)}`);
  const prefix = `${c.stepId}#${where}#`;
  const other = [...ran].filter((k) => k.startsWith(prefix)).map((k) => k.slice(prefix.length));
  return result(false, expected, other.length > 0 ? `it matched branch ${other.join(' and ')}` : ran.has(c.stepId) ? 'it ran, and no branch matched' : 'it did not run (or was skipped)');
}

export function evaluatePredicate(p: Predicate, env: EvalEnv): PredicateResult {
  switch (p.kind) {
    case 'url':
      return urlHolds(p, env.state);
    case 'text':
      return textHolds(p, env.state);
    case 'textLoose':
      return looseHolds(p, env.state);
    case 'element':
      return elementHolds(p, env.state);
    case 'dialog':
      return dialogHolds(p, env.state);
    case 'value':
      return valueHolds(p, env.state);
    case 'request':
      return requestHolds(p, env.observation);
    case 'nativeDialog':
      return nativeDialogHolds(p, env.nativeDialogs);
    case 'layout': {
      const v = evaluateLayout(p, env.state.snapshot, env.geometry);
      return result(v.holds, v.expected, v.actual, v.notApplicable);
    }
    case 'size': {
      const v = evaluateSize(p, env.state.snapshot, env.geometry);
      const r = result(v.holds, v.expected, v.actual, v.notApplicable);
      const target = locateOne(env.state.snapshot, p.target.targetName, p.target.locator);
      return target.ok ? about(target.el, r) : r;
    }
    case 'stepRan':
      return stepRanHolds(p, env.ranSteps);
    case 'matched':
      return matchedHolds(p, env.ranSteps);
  }
}

/** One condition, or `any` of predicates. */
export function evaluateCondition(c: Condition, env: EvalEnv): PredicateResult {
  if (c.kind !== 'any') return evaluatePredicate(c, env);
  const each = c.of.map((p) => evaluatePredicate(p, env));
  const holds = each.some((r) => r.holds);
  const applicable = each.filter((r) => r.notApplicable !== true);
  const first = each.findIndex((r) => r.holds);
  return result(
    holds,
    `any of: ${each.map((r) => r.expected).join('; ')}`,
    holds ? `matched branch ${String(first + 1)} of ${String(each.length)}: ${each[first]!.expected}; ${each.map((r) => r.actual).join('; ')}` : each.map((r) => r.actual).join('; '),
    !holds && applicable.length === 0 ? true : undefined,
    holds ? { index: first + 1, of: each.length, label: each[first]!.expected } : undefined,
  );
}

/** The recorded form of one evaluated condition: id, kind, plain-words label, verdict. */
export function checkOutcomeOf(c: Condition | Check, id: string, env: EvalEnv): CheckOutcome {
  const r = evaluateCondition(c, env);
  return {
    id,
    kind: c.kind,
    label: describeCheck(c as Check),
    status: r.notApplicable === true ? 'not-applicable' : r.holds ? 'pass' : 'fail',
    expected: r.expected,
    actual: r.actual,
    ...(r.holds && r.branch !== undefined ? { branch: r.branch } : {}),
    ...(r.element !== undefined ? { element: r.element } : {}),
  };
}

/** `evaluate` of the StepEngine: each condition or check on one page state. Ids are `step:<id>` (a check without an id is `step:check-<n>`). */
export function evaluateAll(conditions: ReadonlyArray<Condition | Check>, env: EvalEnv): CheckOutcome[] {
  return conditions.map((c, i) => checkOutcomeOf(c, `step:${(c as Check).id ?? `check-${String(i + 1)}`}`, env));
}

/** A condition in the sentence the wait and when messages use. */
export function wordsOf(c: Condition): string {
  return describeCondition(c);
}
