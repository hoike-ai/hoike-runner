import type { A11ySnapshot, DateField, Landmark } from '../core/driver.js';
import type { TargetLocator } from '../control/types.js';
import { sameName } from '../control/near.js';
import { identify, matchesRegion, type IdentifiedElement } from '../screens/identity.js';
import { dateFieldElements, narrowTargets, pickDateField, pickNamedElement } from '../screens/step-resolver.js';

// Finding the element a step or a condition means (unique-targets rules), and proving the minimal locator that
// makes a recorded step select exactly the element it acted on (invariant 16).

export type Located = { ok: true; el: IdentifiedElement } | { ok: false; message: string; actual: string[] };

/** Resolve a name + locator to ONE element by the unique-targets rules, or say why not. */
export function locateOne(snapshot: A11ySnapshot, name: string, locator?: TargetLocator): Located {
  const picked = pickNamedElement(name, locator, snapshot);
  if (picked.ok) return picked;
  return { ok: false, message: picked.diff.message, actual: Array.isArray(picked.diff.actual) ? (picked.diff.actual as unknown[]).map(String) : [String(picked.diff.actual)] };
}

/**
 * The elements a name + locator could mean, WITHOUT the "pick one" rule: exact-name matches filtered by the
 * locator's role, region and ordinal. Empty means the target is absent. Ambiguity is not absence.
 */
export function locateAll(snapshot: A11ySnapshot, name: string, locator?: TargetLocator): IdentifiedElement[] {
  return narrowPool(identify(snapshot.elements).filter((e) => sameName(e.name, name)), locator);
}

/** The date, time and date-time fields a name + locator could mean (the same filter as `locateAll`). Empty means there is none. */
export function locateAllDateFields(snapshot: A11ySnapshot, name: string, locator?: TargetLocator): Array<IdentifiedElement & { field: DateField }> {
  return narrowPool(dateFieldElements(snapshot).filter((e) => sameName(e.name, name)), locator);
}

function narrowPool<E extends IdentifiedElement>(named: E[], locator?: TargetLocator): E[] {
  let pool = named;
  if (locator?.role !== undefined) pool = pool.filter((e) => e.role === locator.role);
  if (locator?.region !== undefined) pool = pool.filter((e) => matchesRegion(e.region, locator.region!));
  if (locator?.ordinal !== undefined) pool = pool.length >= locator.ordinal ? [pool[locator.ordinal - 1]!] : [];
  return pool;
}

/** Resolve a date field by its label + locator. */
export function locateDateField(snapshot: A11ySnapshot, name: string, locator?: TargetLocator): { ok: true; el: IdentifiedElement; field: DateField } | { ok: false; message: string } {
  const r = pickDateField(name, locator, snapshot);
  return r.ok ? r : { ok: false, message: r.diff.message };
}

/** Find the same element again on a later snapshot (refs can change between snapshots): same ref and name, else the one match by role, name and region, else the one by role and name. */
export function refind(snapshot: A11ySnapshot, was: { ref: string; role: string; name?: string | undefined; region?: Landmark[] | undefined }): IdentifiedElement | undefined {
  const all = identify(snapshot.elements);
  const sameRef = all.find((e) => e.ref === was.ref && e.role === was.role && (e.name ?? '') === (was.name ?? ''));
  if (sameRef) return sameRef;
  const byName = all.filter((e) => e.role === was.role && (e.name ?? '') === (was.name ?? ''));
  if (byName.length === 1) return byName[0]!;
  const key = (r: Landmark[] | undefined): string => JSON.stringify((r ?? []).map((l) => [l.role, l.name ?? '']));
  const byRegion = byName.filter((e) => key(e.region) === key(was.region));
  return byRegion.length === 1 ? byRegion[0] : undefined;
}

/** Find the same date field again: the same first-segment ref, else the one field with that label. */
export function refindDateField(snapshot: A11ySnapshot, was: DateField): DateField | undefined {
  const fields = dateFieldElements(snapshot).map((e) => e.field);
  const byRef = fields.find((f) => f.segments[0]?.ref === was.segments[0]?.ref && f.name === was.name);
  if (byRef) return byRef;
  const byName = fields.filter((f) => f.name === was.name && f.kind === was.kind);
  return byName.length === 1 ? byName[0] : undefined;
}

// ---- minimal locator ----

/** The non-empty subsequences of a region, fewest landmarks first; for each, role-only landmarks before named ones. */
function regionOptions(region: Landmark[]): Landmark[][] {
  const out: Landmark[][] = [];
  const n = Math.min(region.length, 8);
  const masks: number[] = [];
  for (let m = 1; m < 1 << n; m++) masks.push(m);
  const bits = (m: number): number => m.toString(2).split('1').length - 1;
  masks.sort((a, b) => bits(a) - bits(b) || b - a); // fewest landmarks; among equals, the innermost ones first
  for (const m of masks) {
    const picked = region.slice(0, n).filter((_, i) => (m & (1 << i)) !== 0);
    out.push(picked.map((l) => ({ role: l.role })));
    if (picked.some((l) => l.name !== undefined)) out.push(picked.map((l) => ({ role: l.role, ...(l.name !== undefined ? { name: l.name } : {}) })));
  }
  return out;
}

const sameLocator = (a: TargetLocator | undefined, b: TargetLocator | undefined): boolean => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

/**
 * The smallest locator that makes the unique-targets rules select exactly `acted` among the elements named `name`,
 * proven with `narrowTargets` (never assumed). Tried in order of cost: no locator, a role, a region, a role and a region,
 * and last an ordinal. `fallback` (the locator the step ran with) is the final candidate: it already resolved, so the
 * search always ends in a proof. Returns `{}` when no locator is needed.
 */
export function minimalLocator(exact: IdentifiedElement[], acted: IdentifiedElement, fallback?: TargetLocator): { locator?: TargetLocator } {
  const name = acted.name ?? '';
  const proves = (loc: TargetLocator | undefined): boolean => {
    const r = narrowTargets(name, exact, loc);
    return r.ok && r.el.ref === acted.ref;
  };
  const candidates: Array<TargetLocator | undefined> = [undefined, { role: acted.role }];
  const regions = acted.region !== undefined ? regionOptions(acted.region) : [];
  for (const region of regions) candidates.push({ region });
  for (const region of regions) candidates.push({ role: acted.role, region });

  // An ordinal is the last resort: among the same role, within the full unnamed region when there is one.
  const sameRole = exact.filter((e) => e.role === acted.role);
  const fullRegion = acted.region !== undefined && acted.region.length > 0 ? acted.region.map((l) => ({ role: l.role })) : undefined;
  if (fullRegion) {
    const pool = sameRole.filter((e) => matchesRegion(e.region, fullRegion));
    const k = pool.findIndex((e) => e.ref === acted.ref);
    if (k >= 0) candidates.push({ role: acted.role, region: fullRegion, ordinal: k + 1 });
  }
  const k = sameRole.findIndex((e) => e.ref === acted.ref);
  if (k >= 0) candidates.push({ role: acted.role, ordinal: k + 1 });
  if (fallback !== undefined) candidates.push(fallback);

  for (const c of candidates) {
    if (proves(c)) return c !== undefined && !sameLocator(c, undefined) ? { locator: c } : {};
  }
  return fallback !== undefined ? { locator: fallback } : {};
}
