import type { BrowserDriver, A11ySnapshot } from '../../core/driver.js';
import { forwardOptional } from './forward.js';
import { computeUIStateSig, type DataFacets } from '../../abstraction/ui-state-sig.js';

/**
 * Wrap a BrowserDriver so its snapshots carry the SEMANTIC UIStateSig
 * (value-erased structural sig + adapter facets) instead of the medium's
 * placeholder content hash. Facets are supplied by the run (the driver cannot
 * know them); everything else delegates to `inner`.
 */
export function withSemanticSig(inner: BrowserDriver, facets?: DataFacets): BrowserDriver {
  return {
    open: (url) => inner.open(url),
    applyAuth: (state) => inner.applyAuth(state),
    dispatch: (event) => inner.dispatch(event),
    close: () => inner.close(),
    ...forwardOptional(inner),
    snapshot: async (opts): Promise<A11ySnapshot> => {
      const snap = await inner.snapshot(opts);
      return { ...snap, sig: computeUIStateSig({ snapshot: snap, ...(facets !== undefined ? { facets } : {}) }).value };
    },
  };
}
