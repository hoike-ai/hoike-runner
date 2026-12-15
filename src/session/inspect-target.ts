import type { A11ySnapshot } from '../core/driver.js';
import type { TargetLocator } from '../control/types.js';
import { selectorTarget } from '../medium/browser/target-ref.js';
import { pickNamedElement } from '../screens/step-resolver.js';

// How `inspect` finds its target. The caller names it in one of the ways a step can: role and name (like a
// step's `targetName`), a CSS selector, an `@ref`, or a semantic locator. The driver takes one string (target-ref.ts), so this
// turns the object into that string. A named element is resolved from the page's own snapshot, with the same unique-targets
// rules a step uses, so "the Save button" means the same thing here as in a step.

const LOCATOR_KINDS = ['text', 'label', 'placeholder', 'alt', 'title', 'testid'] as const;
export const INSPECT_VERBS = ['value', 'attr', 'box', 'styles', 'count', 'text', 'visible', 'enabled', 'checked'] as const;

export type InspectVerb = (typeof INSPECT_VERBS)[number];

export type ResolvedInspectTarget = { ok: true; ref: string } | { ok: false; message: string };

const str = (v: unknown): string | undefined => (typeof v === 'string' && v !== '' ? v : undefined);

export function resolveInspectTarget(verb: InspectVerb, target: Record<string, unknown>, snapshot: A11ySnapshot): ResolvedInspectTarget {
  const exact = target['exact'] === true;
  const ref = str(target['ref']);
  if (ref !== undefined) return { ok: true, ref: selectorTarget('ref', ref) };
  const selector = str(target['selector']);
  if (selector !== undefined) return { ok: true, ref: selectorTarget('css', selector) };
  if (verb === 'count') return { ok: false, message: 'count takes a CSS selector: { "selector": "button.save" }' };
  for (const kind of LOCATOR_KINDS) {
    const v = str(target[kind]);
    if (v !== undefined) return { ok: true, ref: selectorTarget(kind, v, { exact }) };
  }
  const name = str(target['name']);
  if (name !== undefined) {
    // Role and name, like a step's targetName. `role`, `region` and `ordinal` narrow it, as a step's locator does.
    const locator: TargetLocator = {
      ...(str(target['role']) !== undefined ? { role: str(target['role'])! } : {}),
      ...(Array.isArray(target['region']) ? { region: target['region'] as NonNullable<TargetLocator['region']> } : {}),
      ...(typeof target['ordinal'] === 'number' ? { ordinal: target['ordinal'] } : {}),
    };
    const picked = pickNamedElement(name, Object.keys(locator).length > 0 ? locator : undefined, snapshot);
    if (!picked.ok) return { ok: false, message: picked.diff.message };
    return { ok: true, ref: selectorTarget('ref', picked.el.ref) };
  }
  const role = str(target['role']);
  if (role !== undefined) return { ok: true, ref: selectorTarget('role', role, { exact }) };
  return { ok: false, message: 'target needs a way to find the element: { "name": "Save" }, { "selector": ".save" }, { "text": "..." }, { "label": "..." }, { "placeholder": "..." }, { "testid": "..." }, { "role": "button" } or { "ref": "@e12" }' };
}
