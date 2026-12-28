import { createHash } from 'node:crypto';
import type { UIStateSig } from '../core/types.js';
import type { A11ySnapshot } from '../core/driver.js';
import { structuralSignature } from './structural-sig.js';

export type DataFacets = Record<string, string | number | boolean>;

/** Goes up when the same page would get another signature: one of an older version equals none of this. 2 counts repeated rows once, and leaves out the page's address and the role. */
const SIG_VERSION = 'v2';

export function serializeFacets(facets: DataFacets): string {
  return Object.keys(facets)
    .sort()
    .map((k) => `${k}=${String(facets[k])}`)
    .join(';');
}

export interface UIStateInput {
  snapshot: A11ySnapshot;
  facets?: DataFacets;
}

export function uiStateSigComponents(input: UIStateInput): { structural: string; facets: string } {
  return { structural: structuralSignature(input.snapshot), facets: serializeFacets(input.facets ?? {}) };
}

/**
 * What a page looks like: two of the same screen, environment and role with different signatures mean that it
 * changed. It never says which screen a page is.
 *
 * Hash uses a JSON-encoded, version-tagged canonical form to avoid delimiter collisions. Facets are sorted by
 * key for order-determinism.
 */
export function computeUIStateSig(input: UIStateInput): UIStateSig {
  const sortedFacets = Object.keys(input.facets ?? {}).sort().map((k) => [k, (input.facets ?? {})[k]]);
  const canonical = JSON.stringify([SIG_VERSION, structuralSignature(input.snapshot), sortedFacets]);
  return { value: `uss:${SIG_VERSION}:` + createHash('sha1').update(canonical).digest('hex') };
}
