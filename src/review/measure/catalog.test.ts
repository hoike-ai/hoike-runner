import { describe, expect, it } from 'vitest';
import { builtInCatalog, builtInChecks, catalogFromRubric, withFallback } from './catalog.js';

describe('check catalog', () => {
  it('has every Hoʻike and web-vitals check of the spec table, each with its category leaf', () => {
    const ids = builtInChecks().map((c) => c.id);
    for (const id of ['hk:target-size', 'hk:input-font', 'hk:viewport-meta', 'hk:reflow', 'hk:nesting', 'hk:header-bands', 'hk:chrome-share', 'hk:edge-alignment', 'hk:lonely-control', 'hk:trailing-meta-gap', 'hk:row-structure', 'hk:dead-space', 'hk:duplicate-actions', 'hk:loading-stuck', 'hk:write-on-open', 'hk:journey-metrics', 'wv:lcp', 'wv:cls', 'wv:inp', 'wv:fcp', 'wv:ttfb']) expect(ids).toContain(id);
    for (const c of builtInChecks()) expect(c.categories.length, c.id).toBeGreaterThan(0);
  });

  it('proposes findings for exactly the objective checks, and never for a composition signal', () => {
    const auto = builtInChecks().filter((c) => c.autoPropose).map((c) => c.id).sort();
    expect(auto).toEqual(['hk:input-font', 'hk:loading-stuck', 'hk:reflow', 'hk:viewport-meta', 'hk:write-on-open']);
  });

  it('builds a catalog from stored checks and falls back to the built-in one', () => {
    const cat = catalogFromRubric([{ id: 'hk:header-bands', engine: 'hoike', version: 'x', measurability: 'A', title: 't', lens: 'composition', basis: ['image'], applies: {}, implements: ['a:b'], categories: ['UX.X'], autoPropose: true, thresholds: { signalBands: 9 }, status: 'active' }]);
    expect(cat.get('hk:header-bands')).toMatchObject({ implements: ['a:b'], categories: ['UX.X'], autoPropose: true, thresholds: { signalBands: 9 } });
    expect(cat.get('hk:dead-space')!.categories).toContain('UX.LAYOUT.WHITESPACE');
    expect(cat.get('axe:nothing')).toBeUndefined();
    expect(withFallback({ get: () => undefined }).get('hk:reflow')).toBeDefined();
    expect(builtInCatalog.get('hk:reflow')!.autoPropose).toBe(true);
  });
});
