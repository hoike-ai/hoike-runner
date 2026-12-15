import { describe, it, expect } from 'vitest';
import { identify, regionLabel, parseRegionLabel, matchesRegion, candidateOf } from './identity.js';
import type { SnapshotElement } from '../core/driver.js';

const MENU = [{ role: 'banner' }, { role: 'navigation', name: 'Main' }];
const el = (ref: string, role: string, name: string | undefined, region?: SnapshotElement['region']): SnapshotElement => ({ ref, role, ...(name !== undefined ? { name } : {}), ...(region !== undefined ? { region } : {}) });

describe('identify', () => {
  it('a unique name has no ordinal', () => {
    const [a] = identify([el('@e1', 'link', 'Pricing', MENU)]);
    expect(a!.ordinal).toBeUndefined();
    expect(a!.identity).toBe('link "Pricing" in banner > navigation "Main"');
  });

  it('the same name in two regions needs no ordinals', () => {
    const out = identify([el('@e1', 'link', 'For members', MENU), el('@e2', 'link', 'For members', [{ role: 'contentinfo' }])]);
    expect(out.map((e) => e.ordinal)).toEqual([undefined, undefined]);
    expect(out.map((e) => e.identity)).toEqual(['link "For members" in banner > navigation "Main"', 'link "For members" in contentinfo']);
  });

  it('the same name twice in one region gets #1 and #2 in document order', () => {
    const out = identify([el('@e1', 'link', 'Edit', []), el('@e9', 'link', 'Other', []), el('@e2', 'link', 'Edit', [])]);
    expect(out.map((e) => e.ordinal)).toEqual([1, undefined, 2]);
    expect(out[2]!.identity).toBe('link "Edit" in page #2');
  });

  it('role is part of identity: a link and a button with one name are not tied', () => {
    expect(identify([el('@e1', 'link', 'Go', []), el('@e2', 'button', 'Go', [])]).map((e) => e.ordinal)).toEqual([undefined, undefined]);
  });

  it('no name renders (no name); no ancestry renders unknown', () => {
    expect(identify([el('@e1', 'button', undefined)])[0]!.identity).toBe('button (no name) in unknown');
  });

  it('candidateOf is the serialisable shape', () => {
    const [a] = identify([el('@e1', 'link', 'Edit', []), el('@e2', 'link', 'Edit', [])]);
    expect(candidateOf(a!)).toEqual({ role: 'link', name: 'Edit', region: [], ordinal: 1, identity: 'link "Edit" in page #1' });
  });
});

describe('regionLabel', () => {
  it('renders chains, page and unknown', () => {
    expect(regionLabel(MENU)).toBe('banner > navigation "Main"');
    expect(regionLabel([])).toBe('page');
    expect(regionLabel(undefined)).toBe('unknown');
  });

  it('round-trips with parseRegionLabel, including quotes and ">" inside a name', () => {
    for (const r of [MENU, [{ role: 'contentinfo' }], [{ role: 'region', name: 'Say "hi" > bye' }], []]) {
      expect(parseRegionLabel(regionLabel(r))).toEqual(r);
    }
    expect(parseRegionLabel(regionLabel(undefined))).toBeUndefined();
  });

  it('rejects text that is not a region', () => {
    expect(parseRegionLabel('banner >> nav')).toBeUndefined();
    expect(parseRegionLabel('12 nav')).toBeUndefined();
  });
});

describe('matchesRegion', () => {
  it('segments must appear in order (a subsequence)', () => {
    expect(matchesRegion(MENU, [{ role: 'banner' }])).toBe(true);
    expect(matchesRegion(MENU, [{ role: 'navigation' }])).toBe(true);
    expect(matchesRegion(MENU, [{ role: 'banner' }, { role: 'navigation', name: 'Main' }])).toBe(true);
    expect(matchesRegion(MENU, [{ role: 'navigation' }, { role: 'banner' }])).toBe(false);
  });
  it('a named segment needs an equal name; an unnamed one matches any', () => {
    expect(matchesRegion(MENU, [{ role: 'navigation', name: 'Footer' }])).toBe(false);
    expect(matchesRegion([{ role: 'navigation' }], [{ role: 'navigation', name: 'Main' }])).toBe(false);
  });
  it('[] matches only an element in no landmark', () => {
    expect(matchesRegion([], [])).toBe(true);
    expect(matchesRegion(MENU, [])).toBe(false);
  });
  it('an element with no ancestry matches nothing', () => {
    expect(matchesRegion(undefined, [])).toBe(false);
    expect(matchesRegion(undefined, [{ role: 'banner' }])).toBe(false);
  });
  it('a role must match', () => {
    expect(matchesRegion([{ role: 'contentinfo' }], [{ role: 'banner' }])).toBe(false);
  });
});
