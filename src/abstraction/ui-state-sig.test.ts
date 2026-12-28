import { describe, it, expect } from 'vitest';
import { computeUIStateSig, serializeFacets, uiStateSigComponents } from './ui-state-sig.js';
import type { A11ySnapshot } from '../core/driver.js';

const snap = (over: Partial<A11ySnapshot> = {}): A11ySnapshot => ({ url: '/x', sig: 's', elements: [{ ref: '@e1', role: 'button', name: 'Go' }], ...over });

describe('serializeFacets', () => {
  it('is deterministic with sorted keys', () => {
    expect(serializeFacets({ b: 2, a: 'x', c: true })).toBe('a=x;b=2;c=true');
    expect(serializeFacets({})).toBe('');
  });
});

describe('computeUIStateSig', () => {
  it('is stable for identical inputs, and says which version of the signature it is', () => {
    expect(computeUIStateSig({ snapshot: snap() })).toEqual(computeUIStateSig({ snapshot: snap() }));
    expect(computeUIStateSig({ snapshot: snap() }).value).toMatch(/^uss:v2:[0-9a-f]{40}$/);
  });

  it('says what a page looks like, not where it is', () => {
    expect(computeUIStateSig({ snapshot: snap({ url: '/groups/anna' }) })).toEqual(computeUIStateSig({ snapshot: snap({ url: '/people/7?tab=a' }) }));
    expect(computeUIStateSig({ snapshot: snap({ elements: [] }) })).not.toEqual(computeUIStateSig({ snapshot: snap() }));
  });

  it('differs when a data facet differs (paywall)', () => {
    expect(computeUIStateSig({ snapshot: snap(), facets: { paywall: false } }).value)
      .not.toBe(computeUIStateSig({ snapshot: snap(), facets: { paywall: true } }).value);
  });

  it('exposes pre-hash components', () => {
    expect(uiStateSigComponents({ snapshot: snap(), facets: { paywall: true } })).toEqual({ structural: 'button:go', facets: 'paywall=true' });
  });
});
