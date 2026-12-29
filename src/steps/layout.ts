import type { Condition, LayoutBetweenKind, LayoutCondition, Predicate, SizeCondition, TargetRef } from '../control/types.js';
import type { A11ySnapshot, Box, BrowserDriver, LayoutFact, LayoutProbeTarget, Landmark } from '../core/driver.js';
import { identify, type IdentifiedElement } from '../screens/identity.js';
import { locateAll, locateOne } from './locate.js';
import { plainError } from './plain-error.js';
import { landmarkLabel } from './util.js';

// Layout checks (LC-1): `layout` (where A sits against B) and `size` (how big the target is, how many lines its label wraps to). Geometry comes from ONE page call per step
// (`driver.layoutFacts`); reading order and "between" come from the accessibility snapshot the step already took. Pure apart from `readGeometry`, and no model.

/** What the one page call returned for the elements a step's layout and size checks name, by snapshot ref. */
export interface GeometryRead {
  byRef: ReadonlyMap<string, LayoutFact>;
  /** Why geometry is not there (the browser cannot give it, or the read failed), in words. Absent when it was read. */
  unavailable?: string;
  /** More elements were named than one probe measures: the ones past the cap were not measured. */
  capped?: true;
}

/** The most elements one step's checks may have measured (the page program is synchronous). Past it, a check is not-applicable with that reason. */
export const MAX_PROBE_TARGETS = 40;
export const DEFAULT_TOLERANCE_PX = 2;
export const DEFAULT_BETWEEN: readonly LayoutBetweenKind[] = ['heading', 'landmark'];

const isLayout = (p: { kind: string }): p is LayoutCondition => p.kind === 'layout';
const isSize = (p: { kind: string }): p is SizeCondition => p.kind === 'size';
const predicatesOf = (c: Condition): Predicate[] => (c.kind === 'any' ? c.of : [c]);

/** The layout and size predicates among conditions (an `any` is looked into). */
export function layoutPredicatesOf(conditions: ReadonlyArray<Condition>): Array<LayoutCondition | SizeCondition> {
  return conditions.flatMap(predicatesOf).filter((p): p is LayoutCondition | SizeCondition => isLayout(p) || isSize(p));
}

/** Does this predicate need boxes? `before`, `after` and `adjacent` read the reading order alone, unless a gap bound asks for the boxes. */
function needsBoxes(p: LayoutCondition | SizeCondition): boolean {
  if (p.kind === 'size') return true;
  return !(p.relation === 'before' || p.relation === 'after' || p.relation === 'adjacent') || p.maxGapPx !== undefined;
}

/** The targets of a predicate that needs boxes, as references. */
function refsOf(p: LayoutCondition | SizeCondition): TargetRef[] {
  return p.kind === 'size' ? [p.target] : [p.a, p.b];
}

/** The element a target means, when exactly one does. */
function resolve(snapshot: A11ySnapshot, t: TargetRef): IdentifiedElement | undefined {
  const r = locateOne(snapshot, t.targetName, t.locator);
  return r.ok ? r.el : undefined;
}

/** The probe targets for the checks that need boxes: each element once, tied to the page by role, name and its place among the same role and name. */
export function probeTargetsOf(conditions: ReadonlyArray<Condition>, snapshot: A11ySnapshot): Array<{ ref: string; target: LayoutProbeTarget }> {
  const all = identify(snapshot.elements);
  const out = new Map<string, { ref: string; target: LayoutProbeTarget }>();
  for (const p of layoutPredicatesOf(conditions)) {
    if (!needsBoxes(p)) continue;
    for (const t of refsOf(p)) {
      const el = resolve(snapshot, t);
      if (el === undefined || out.has(el.ref)) continue;
      const same = all.filter((e) => e.role === el.role && (e.name ?? '') === (el.name ?? ''));
      out.set(el.ref, { ref: el.ref, target: { role: el.role, ...(el.name !== undefined ? { name: el.name } : {}), ordinal: Math.max(0, same.findIndex((e) => e.ref === el.ref)) } });
    }
  }
  return [...out.values()].slice(0, MAX_PROBE_TARGETS);
}

/** How many distinct elements the checks name, before the cap. */
function namedCount(conditions: ReadonlyArray<Condition>, snapshot: A11ySnapshot): number {
  const refs = new Set<string>();
  for (const p of layoutPredicatesOf(conditions)) {
    if (!needsBoxes(p)) continue;
    for (const t of refsOf(p)) {
      const el = resolve(snapshot, t);
      if (el !== undefined) refs.add(el.ref);
    }
  }
  return refs.size;
}

/**
 * The geometry the step's layout and size checks need, in ONE page call. Undefined when no check needs boxes. A driver that cannot give boxes, or a read that fails,
 * is said in `unavailable`: the checks then answer "not applicable" instead of guessing.
 */
export async function readGeometry(driver: BrowserDriver, conditions: ReadonlyArray<Condition>, snapshot: A11ySnapshot): Promise<GeometryRead | undefined> {
  const wanted = probeTargetsOf(conditions, snapshot);
  if (wanted.length === 0) return undefined;
  if (driver.layoutFacts === undefined) return { byRef: new Map(), unavailable: 'this browser cannot measure the page' };
  try {
    const facts = await driver.layoutFacts(wanted.map((w) => w.target));
    return { byRef: new Map(wanted.map((w, i) => [w.ref, facts[i] ?? { found: false }])), ...(namedCount(conditions, snapshot) > wanted.length ? { capped: true as const } : {}) };
  } catch (err) {
    return { byRef: new Map(), unavailable: `the page could not be measured: ${plainError(err)}`.slice(0, 200) };
  }
}

// ---- words ----

const px = (n: number): string => `${String(Math.round(n))} px`;
const q = (s: string): string => `"${s}"`;
const name = (t: TargetRef): string => q(t.targetName);

const RELATION_WORDS: Record<LayoutCondition['relation'], string> = {
  above: 'is above', below: 'is below', leftOf: 'is left of', rightOf: 'is right of', before: 'comes before', after: 'comes after', adjacent: 'is next to',
};

/** A layout condition in words: `"New study" is above "Search studies"`. */
export function describeLayout(c: LayoutCondition): string {
  const between = c.relation === 'adjacent' ? `, with no ${(c.between ?? DEFAULT_BETWEEN).join(' or ')} between them` : '';
  const order = c.relation === 'before' || c.relation === 'after' ? ' in reading order' : '';
  const gap = c.maxGapPx !== undefined ? `, at most ${px(c.maxGapPx)} apart` : '';
  return `${name(c.a)} ${RELATION_WORDS[c.relation]} ${name(c.b)}${order}${between}${gap}`;
}

/** A size condition in words: `"Row menu" is at least 44 px wide and 44 px high`. */
export function describeSize(c: SizeCondition): string {
  const parts: string[] = [];
  if (c.minWidthPx !== undefined && c.minHeightPx !== undefined) parts.push(`at least ${px(c.minWidthPx)} wide and ${px(c.minHeightPx)} high`);
  else if (c.minWidthPx !== undefined) parts.push(`at least ${px(c.minWidthPx)} wide`);
  else if (c.minHeightPx !== undefined) parts.push(`at least ${px(c.minHeightPx)} high`);
  if (c.maxLines !== undefined) parts.push(c.maxLines === 1 ? 'on one line' : `on at most ${String(c.maxLines)} lines`);
  return `${name(c.target)} is ${parts.join(' and ')}`;
}

// ---- evaluation ----

export interface LayoutVerdict {
  holds: boolean;
  expected: string;
  actual: string;
  /** The check cannot be answered here (no geometry). */
  notApplicable?: boolean;
}

const bottom = (b: Box): number => b.y + b.height;
const right = (b: Box): number => b.x + b.width;

/** Both targets, or the failure to find them in words (`target_not_found: ...`, with the usual did-you-mean). */
function resolveBoth(snapshot: A11ySnapshot, refs: TargetRef[]): { ok: true; els: IdentifiedElement[] } | { ok: false; message: string } {
  const els: IdentifiedElement[] = [];
  for (const t of refs) {
    const r = locateOne(snapshot, t.targetName, t.locator);
    if (!r.ok) return { ok: false, message: `${locateAll(snapshot, t.targetName, t.locator).length === 0 ? 'target_not_found' : 'ambiguous_target'}: ${r.message}` };
    els.push(r.el);
  }
  return { ok: true, els };
}

/** The elements strictly between two reading positions that are of one of the kinds, each in words. */
export function betweenIn(snapshot: A11ySnapshot, a: IdentifiedElement, b: IdentifiedElement, kinds: readonly LayoutBetweenKind[]): string[] {
  const idx = (e: IdentifiedElement): number => snapshot.elements.findIndex((x) => x.ref === e.ref);
  const [lo, hi] = [idx(a), idx(b)].sort((x, y) => x - y) as [number, number];
  const key = (l: Landmark): string => `${l.role}\u0000${l.name ?? ''}`;
  const own = new Set([...(a.region ?? []), ...(b.region ?? [])].map(key));
  const found: string[] = [];
  const note = (s: string): void => { if (!found.includes(s)) found.push(s); };
  for (const e of snapshot.elements.slice(lo + 1, hi)) {
    if (kinds.includes('any')) note(`${e.role}${e.name !== undefined ? ` ${q(e.name)}` : ''}`);
    if (kinds.includes('heading') && e.role === 'heading') note(`heading${e.name !== undefined ? ` ${q(e.name)}` : ''}`);
    if (kinds.includes('interactive') && INTERACTIVE.has(e.role)) note(`${e.role}${e.name !== undefined ? ` ${q(e.name)}` : ''}`);
    if (kinds.includes('landmark')) for (const l of e.region ?? []) if (!own.has(key(l))) note(landmarkLabel(l));
  }
  return found;
}

const INTERACTIVE: ReadonlySet<string> = new Set(['button', 'link', 'textbox', 'searchbox', 'combobox', 'checkbox', 'radio', 'switch', 'slider', 'spinbutton', 'tab', 'menuitem', 'menuitemcheckbox', 'menuitemradio', 'option', 'listbox']);

/** `a` against `b` by box. Says what is observed, with the numbers, whether or not it holds. */
function geometry(rel: 'above' | 'below' | 'leftOf' | 'rightOf', a: Box, b: Box, an: string, bn: string, tol: number): { holds: boolean; gap: number; seen: string } {
  const above = bottom(a) <= b.y + tol;
  const below = a.y >= bottom(b) - tol;
  const left = right(a) <= b.x + tol;
  const rightOf = a.x >= right(b) - tol;
  const vSeen = above
    ? `${an} is above ${bn} (its bottom is ${px(bottom(a))}, the top of ${bn} is ${px(b.y)})`
    : below
      ? `${an} is below ${bn} (its top is ${px(a.y)}, the bottom of ${bn} is ${px(bottom(b))})`
      : `${an} overlaps ${bn} vertically (it spans ${px(a.y)} to ${px(bottom(a))}, ${bn} spans ${px(b.y)} to ${px(bottom(b))})`;
  const hSeen = left
    ? `${an} is left of ${bn} (its right edge is ${px(right(a))}, the left edge of ${bn} is ${px(b.x)})`
    : rightOf
      ? `${an} is right of ${bn} (its left edge is ${px(a.x)}, the right edge of ${bn} is ${px(right(b))})`
      : `${an} overlaps ${bn} horizontally (it spans ${px(a.x)} to ${px(right(a))}, ${bn} spans ${px(b.x)} to ${px(right(b))})`;
  switch (rel) {
    case 'above': return { holds: above, gap: b.y - bottom(a), seen: vSeen };
    case 'below': return { holds: below, gap: a.y - bottom(b), seen: vSeen };
    case 'leftOf': return { holds: left, gap: b.x - right(a), seen: hSeen };
    case 'rightOf': return { holds: rightOf, gap: a.x - right(b), seen: hSeen };
  }
}

/** The space between the facing edges of two boxes (0 when they touch or overlap on both axes). */
function distance(a: Box, b: Box): number {
  const dx = Math.max(0, b.x - right(a), a.x - right(b));
  const dy = Math.max(0, b.y - bottom(a), a.y - bottom(b));
  return Math.hypot(dx, dy);
}

const notThere = (expected: string, why: string): LayoutVerdict => ({ holds: false, expected, actual: why, notApplicable: true });

/** Why a target has no box: the cap, or the page had no element the probe could tie to it. */
const unmeasured = (n: string, geo: GeometryRead | undefined, ref: string): string =>
  geo?.byRef.has(ref) === false && geo.capped === true
    ? `${n} was not measured: the step's checks name more than ${String(MAX_PROBE_TARGETS)} elements, which is more than one page call measures`
    : `${n} was found in the accessibility tree but not measured on the page (no element on the page has its role and exact name)`;

export function evaluateLayout(c: LayoutCondition, snapshot: A11ySnapshot, geo: GeometryRead | undefined): LayoutVerdict {
  const expected = describeLayout(c);
  const both = resolveBoth(snapshot, [c.a, c.b]);
  if (!both.ok) return { holds: false, expected, actual: both.message };
  const [a, b] = both.els as [IdentifiedElement, IdentifiedElement];
  const an = name(c.a);
  const bn = name(c.b);
  const tol = c.tolerancePx ?? DEFAULT_TOLERANCE_PX;
  const order = (e: IdentifiedElement): number => snapshot.elements.findIndex((x) => x.ref === e.ref);
  if (a.ref === b.ref) return { holds: false, expected, actual: `${an} and ${bn} name the same element` };

  if (c.relation === 'before' || c.relation === 'after') {
    const [ia, ib] = [order(a), order(b)];
    const holds = c.relation === 'before' ? ia < ib : ia > ib;
    const seen = ia < ib ? `${an} comes before ${bn}` : `${an} comes after ${bn}`;
    return { holds, expected, actual: `${seen} in reading order (it is element ${String(ia + 1)} and ${bn} is element ${String(ib + 1)} of ${String(snapshot.elements.length)})` };
  }

  let boxes: { a: Box; b: Box } | undefined;
  if (needsBoxes(c)) {
    const fa = geo?.byRef.get(a.ref);
    const fb = geo?.byRef.get(b.ref);
    if (geo === undefined || geo.unavailable !== undefined) return notThere(expected, geo?.unavailable ?? 'the page was not measured');
    if (fa?.box === undefined || fb?.box === undefined) return notThere(expected, fa?.box === undefined ? unmeasured(an, geo, a.ref) : unmeasured(bn, geo, b.ref));
    for (const [f, nm] of [[fa, an], [fb, bn]] as const) if (f.unstable !== undefined) return notThere(expected, `${nm} ${f.unstable}`);
    boxes = { a: fa.box, b: fb.box };
  }

  if (c.relation === 'adjacent') {
    const kinds = c.between ?? DEFAULT_BETWEEN;
    const between = betweenIn(snapshot, a, b, kinds);
    const [first, second] = order(a) <= order(b) ? [an, bn] : [bn, an];
    let holds = between.length === 0;
    let actual = holds ? `nothing of ${kinds.join(' or ')} lies between ${first} and ${second}` : `between ${first} and ${second}: ${between.join('; ')}`;
    if (holds && c.maxGapPx !== undefined && boxes !== undefined) {
      const gap = distance(boxes.a, boxes.b);
      if (gap > c.maxGapPx) {
        holds = false;
        actual = `the gap between ${an} and ${bn} is ${px(gap)} (at most ${px(c.maxGapPx)} allowed)`;
      } else {
        actual += `; the gap is ${px(gap)}`;
      }
    }
    return { holds, expected, actual };
  }

  const g = geometry(c.relation, boxes!.a, boxes!.b, an, bn, tol);
  if (g.holds && c.maxGapPx !== undefined && Math.max(0, g.gap) > c.maxGapPx) {
    return { holds: false, expected, actual: `${g.seen}, but the gap between them is ${px(Math.max(0, g.gap))} (at most ${px(c.maxGapPx)} allowed)` };
  }
  return { holds: g.holds, expected, actual: g.seen };
}

export function evaluateSize(c: SizeCondition, snapshot: A11ySnapshot, geo: GeometryRead | undefined): LayoutVerdict {
  const expected = describeSize(c);
  const found = resolveBoth(snapshot, [c.target]);
  if (!found.ok) return { holds: false, expected, actual: found.message };
  const el = found.els[0]!;
  const n = name(c.target);
  const fact = geo?.byRef.get(el.ref);
  if (geo === undefined || geo.unavailable !== undefined) return notThere(expected, geo?.unavailable ?? 'the page was not measured');
  if (fact?.box === undefined) return notThere(expected, unmeasured(n, geo, el.ref));
  const { width, height } = fact.box;
  const problems: string[] = [];
  if (c.minWidthPx !== undefined && width < c.minWidthPx) problems.push(`${n} is ${px(width)} wide (at least ${px(c.minWidthPx)} asked for)`);
  if (c.minHeightPx !== undefined && height < c.minHeightPx) problems.push(`${n} is ${px(height)} high (at least ${px(c.minHeightPx)} asked for)`);
  let uncounted = false;
  if (c.maxLines !== undefined) {
    if (fact.lines === undefined) uncounted = true;
    else if (fact.lines > c.maxLines) problems.push(`${n} wraps to ${String(fact.lines)} lines (at most ${String(c.maxLines)} allowed)`);
  }
  // A real width or height failure is never hidden by a line count that could not be read.
  if (uncounted && problems.length === 0) return notThere(expected, `the lines of ${n} could not be counted`);
  if (uncounted) problems.push(`the lines of ${n} could not be counted`);
  const measured = `${n} is ${px(width)} by ${px(height)}${fact.lines !== undefined ? ` and ${fact.lines === 1 ? 'on one line' : `wraps to ${String(fact.lines)} lines`}` : ''}`;
  return { holds: problems.length === 0, expected, actual: problems.length === 0 ? measured : problems.join('; ') };
}
