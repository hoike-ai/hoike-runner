import type { LayoutCondition, LayoutRelation, TargetRef } from '../control/types.js';
import type { A11ySnapshot, BrowserDriver } from '../core/driver.js';
import { identify, type IdentifiedElement } from '../screens/identity.js';
import { betweenIn, DEFAULT_BETWEEN, evaluateLayout, readGeometry } from '../steps/layout.js';
import type { ProposedCheck } from '../steps/types.js';
import { locateOne, minimalLocator } from '../steps/locate.js';

// `take_step` with `suggestChecks: true` (layout checks, LC-1): layout facts for the named targets a step touched, read from the page as it is NOW. Deterministic: no model, and
// nothing is added to the journey. Two kinds only:
//   1. the main action (a touched button) against a search or filter field: which is above, below, left of or right of the other;
//   2. a touched search or filter field against the first row-like element after it in reading order ("a list's nearest control"): adjacent, when nothing of heading or
//      landmark lies between them.
// Every proposal is checked against the page before it is offered, so each one HOLDS now: the person decides whether it is a rule worth keeping.

/** A target a step touched, as the step was recorded (its targetName and locator). */
export interface TouchedTarget { stepIndex: number; target: TargetRef }

/** The main action is a button: a link is as likely to be a row of the list, and a row is not an action to keep in order. */
const ACTION_ROLES: ReadonlySet<string> = new Set(['button']);
const FILTER_WORDS = /search|filter|find/i;
const ROW_ROLES: ReadonlySet<string> = new Set(['listitem', 'row', 'option', 'article', 'link']);
export const MAX_PROPOSALS = 6;

const isFilter = (e: IdentifiedElement): boolean => e.role === 'searchbox' || ((e.role === 'textbox' || e.role === 'combobox') && FILTER_WORDS.test(e.name ?? ''));

/** A target for an element, with the smallest locator that selects it. */
function refOf(snapshot: A11ySnapshot, el: IdentifiedElement): TargetRef | undefined {
  if (el.name === undefined || el.name === '') return undefined;
  const same = identify(snapshot.elements).filter((e) => e.name === el.name);
  const { locator } = minimalLocator(same, el);
  return { targetName: el.name, ...(locator !== undefined ? { locator } : {}) };
}

export async function proposeLayoutChecks(driver: BrowserDriver, snapshot: A11ySnapshot, touched: readonly TouchedTarget[]): Promise<ProposedCheck[]> {
  const all = identify(snapshot.elements);
  const filters = all.filter(isFilter);
  if (filters.length === 0) return [];
  type Draft = { stepIndex: number; a: IdentifiedElement; b: IdentifiedElement; relations: LayoutRelation[]; why: string };
  const drafts: Draft[] = [];
  const seen = new Set<string>();
  for (const t of touched) {
    const found = locateOne(snapshot, t.target.targetName, t.target.locator);
    if (!found.ok) continue;
    const el = found.el;
    if (ACTION_ROLES.has(el.role) && !isFilter(el)) {
      // The main action against each filter or search field on the page.
      for (const f of filters.slice(0, 2)) {
        const key = `${el.ref}|${f.ref}`;
        if (seen.has(key)) continue;
        seen.add(key);
        drafts.push({ stepIndex: t.stepIndex, a: el, b: f, relations: ['above', 'below', 'leftOf', 'rightOf'], why: `"${el.name ?? el.role}" sits beside the search or filter field "${f.name ?? f.role}"; this keeps their order` });
      }
    } else if (isFilter(el)) {
      const i = snapshot.elements.findIndex((x) => x.ref === el.ref);
      const next = all.slice(i + 1).find((e) => ROW_ROLES.has(e.role) && !isFilter(e) && e.name !== undefined && e.name !== '');
      if (next === undefined || betweenIn(snapshot, el, next, DEFAULT_BETWEEN).length > 0) continue;
      const key = `${el.ref}|${next.ref}`;
      if (seen.has(key)) continue;
      seen.add(key);
      drafts.push({ stepIndex: t.stepIndex, a: el, b: next, relations: ['adjacent'], why: `nothing separates the field "${el.name ?? el.role}" from the first ${next.role} after it, "${next.name ?? ''}"; this keeps it that way` });
    }
  }
  if (drafts.length === 0) return [];

  const refs = new Map<string, TargetRef>();
  const ref = (e: IdentifiedElement): TargetRef | undefined => {
    if (!refs.has(e.ref)) {
      const r = refOf(snapshot, e);
      if (r !== undefined) refs.set(e.ref, r);
    }
    return refs.get(e.ref);
  };

  // One page call for the boxes of every element in a proposal (none when the browser cannot measure: the reading-order forms are proposed instead).
  const probes: LayoutCondition[] = [];
  for (const d of drafts) {
    const [ta, tb] = [ref(d.a), ref(d.b)];
    if (ta === undefined || tb === undefined || d.relations[0] === 'adjacent') continue;
    probes.push({ kind: 'layout', a: ta, b: tb, relation: 'above' });
  }
  const geo = await readGeometry(driver, probes, snapshot).catch(() => undefined);
  const measured = geo !== undefined && geo.unavailable === undefined;

  const out: ProposedCheck[] = [];
  for (const d of drafts) {
    const [ta, tb] = [ref(d.a), ref(d.b)];
    if (ta === undefined || tb === undefined) continue;
    const candidates: LayoutCondition[] = d.relations[0] === 'adjacent'
      ? [{ kind: 'layout', a: ta, b: tb, relation: 'adjacent' }]
      : measured
        ? d.relations.map((relation): LayoutCondition => ({ kind: 'layout', a: ta, b: tb, relation }))
        : [{ kind: 'layout', a: ta, b: tb, relation: snapshot.elements.findIndex((x) => x.ref === d.a.ref) < snapshot.elements.findIndex((x) => x.ref === d.b.ref) ? 'before' : 'after' }];
    const holding = candidates.find((c) => evaluateLayout(c, snapshot, geo).holds);
    if (holding !== undefined) out.push({ stepIndex: d.stepIndex, check: holding, why: d.why });
  }
  return out.slice(0, MAX_PROPOSALS);
}
