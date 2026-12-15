import type { A11ySnapshot } from '../core/driver.js';

// Note: digit-run erasure (value-equivalence) can over-collapse genuine numbered
// states (e.g. wizard "Step 1" vs "Step 2"); per spec §5 such distinctions should
// be expressed as adapter data facets.
export function normalizeLabel(name: string): string {
  return name.trim().toLowerCase().replace(/\s+/g, ' ').replace(/\d+/g, '#');
}

/**
 * Returns a canonical string representing the structural identity of a UI
 * surface at the value-erased altitude. Tokens are SORTED before joining so
 * that two surfaces with the same multiset of role:label elements produce the
 * same signature regardless of the order the a11y tree emits them (which is
 * non-deterministic during hydration). Order-sensitivity, if ever needed, can
 * be expressed as an adapter data facet rather than in the structural layer.
 */
export function structuralSignature(snapshot: A11ySnapshot): string {
  return snapshot.elements
    .map((el) => `${el.role}:${normalizeLabel(el.name ?? '')}`)
    .sort()
    .join('|');
}
