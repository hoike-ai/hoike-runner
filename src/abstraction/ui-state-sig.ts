import { createHash } from 'node:crypto';
import type { UIStateSig } from '../core/types.js';
import type { A11ySnapshot } from '../core/driver.js';
import { abstractRoute } from './route-pattern.js';
import { structuralSignature } from './structural-sig.js';

export type DataFacets = Record<string, string | number | boolean>;

const SIG_VERSION = 'v1';

export function serializeFacets(facets: DataFacets): string {
  return Object.keys(facets)
    .sort()
    .map((k) => `${k}=${String(facets[k])}`)
    .join(';');
}

export interface UIStateInput {
  url: string;
  role: string;
  snapshot: A11ySnapshot;
  facets?: DataFacets;
}

export function uiStateSigComponents(input: UIStateInput): {
  route: string;
  role: string;
  structural: string;
  facets: string;
} {
  return {
    route: abstractRoute(input.url),
    role: input.role,
    structural: structuralSignature(input.snapshot),
    facets: serializeFacets(input.facets ?? {}),
  };
}

// Hash uses a JSON-encoded, version-tagged canonical form to avoid delimiter
// collisions (e.g. space-containing components would be ambiguous with a
// plain join). Facets are sorted by key for order-determinism.
export function computeUIStateSig(input: UIStateInput): UIStateSig {
  const c = uiStateSigComponents(input);
  const sortedFacets = Object.keys(input.facets ?? {}).sort().map((k) => [k, (input.facets ?? {})[k]]);
  const canonical = JSON.stringify([SIG_VERSION, c.route, c.role, c.structural, sortedFacets]);
  return { value: `uss:${SIG_VERSION}:` + createHash('sha1').update(canonical).digest('hex') };
}
