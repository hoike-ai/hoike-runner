import { describe, it, expect } from 'vitest';
import { computeUIStateSig, serializeFacets, uiStateSigComponents, type UIStateInput } from './ui-state-sig.js';
import type { A11ySnapshot } from '../core/driver.js';

const snap: A11ySnapshot = { url: '/x', sig: 's', elements: [{ ref: '@e1', role: 'button', name: 'Go' }] };
const base = (over: Partial<UIStateInput> = {}): UIStateInput => ({
  url: '/groups/3f1c8a2e-9b4d-4c1a-bf2e-0a1b2c3d4e5f',
  role: 'leader',
  snapshot: snap,
  ...over,
});

describe('serializeFacets', () => {
  it('is deterministic with sorted keys', () => {
    expect(serializeFacets({ b: 2, a: 'x', c: true })).toBe('a=x;b=2;c=true');
    expect(serializeFacets({})).toBe('');
  });
});

describe('computeUIStateSig', () => {
  it('is stable for identical inputs and prefixed', () => {
    expect(computeUIStateSig(base()).value).toBe(computeUIStateSig(base()).value);
    expect(computeUIStateSig(base()).value.startsWith('uss:')).toBe(true);
  });

  it('collapses different concrete ids on the same route', () => {
    const a = computeUIStateSig(base({ url: '/groups/11111111-1111-1111-1111-111111111111' }));
    const b = computeUIStateSig(base({ url: '/groups/22222222-2222-2222-2222-222222222222' }));
    expect(a.value).toBe(b.value);
  });

  it('differs when role differs', () => {
    expect(computeUIStateSig(base({ role: 'leader' })).value)
      .not.toBe(computeUIStateSig(base({ role: 'member' })).value);
  });

  it('differs when a data facet differs (paywall)', () => {
    expect(computeUIStateSig(base({ facets: { paywall: false } })).value)
      .not.toBe(computeUIStateSig(base({ facets: { paywall: true } })).value);
  });

  it('exposes pre-hash components', () => {
    const c = uiStateSigComponents(base({ facets: { paywall: true } }));
    expect(c.route).toBe('/groups/:id');
    expect(c.role).toBe('leader');
    expect(c.structural).toBe('button:go');
    expect(c.facets).toBe('paywall=true');
  });

  it('does not collide when a space-containing component shifts the boundary', () => {
    const a = computeUIStateSig(base({ role: 'leader x' }));   // role contains a space
    const b = computeUIStateSig(base({ role: 'leader' }));     // shorter role
    expect(a.value).not.toBe(b.value);
  });
});
