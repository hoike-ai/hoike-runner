import { describe, expect, it } from 'vitest';
import { fingerprintOf, makeFingerprinter, normalizeAnchor } from './fingerprint.js';

// "the same issue in the same place" ignores the wording and the volatile parts of the anchor, and differs by device class and category.

const base = { productId: 'example', screenKey: 'scr_1', deviceClass: 'phone' as const, categoryLeaf: 'UX.INPUT.TARGETS', anchor: 'button "Save" in main' };

describe('normalizeAnchor', () => {
  it('turns digits into #, dates into @date, removes the scope tag and folds case and whitespace', () => {
    expect(normalizeAnchor('button "Delete 12" in main')).toBe('button "delete #" in main');
    expect(normalizeAnchor('link "Study  hk3fa9c1 Group"')).toBe('link "study group"');
    expect(normalizeAnchor('row "Nov 15"')).toBe('row "@date"');
    expect(normalizeAnchor('row "2026-11-24"')).toBe('row "@date"');
    expect(normalizeAnchor('row "9:05 AM"')).toBe('row "@date"');
    expect(normalizeAnchor('row "15 November 2026"')).toBe('row "@date"');
    expect(normalizeAnchor('  Button   "Save"  ')).toBe('button "save"');
  });

  it('leaves words alone', () => {
    expect(normalizeAnchor('heading "Conversations"')).toBe('heading "conversations"');
  });
});

describe('fingerprintOf', () => {
  it('is 64 hex characters and stable', () => {
    expect(fingerprintOf(base)).toMatch(/^[0-9a-f]{64}$/);
    expect(fingerprintOf(base)).toBe(fingerprintOf({ ...base }));
  });

  it('treats the same anchor with a different count, date or scope tag as the same place', () => {
    expect(fingerprintOf({ ...base, anchor: 'link "Messages 3"' })).toBe(fingerprintOf({ ...base, anchor: 'link "Messages 17"' }));
    expect(fingerprintOf({ ...base, anchor: 'row "Nov 15"' })).toBe(fingerprintOf({ ...base, anchor: 'row "Dec 2"' }));
    expect(fingerprintOf({ ...base, anchor: 'link "Group hk000001"' })).toBe(fingerprintOf({ ...base, anchor: 'link "Group hkabcdef"' }));
  });

  it('differs by product, screen, device class, category and anchor', () => {
    const f = fingerprintOf(base);
    for (const over of [{ productId: 'other' }, { screenKey: 'scr_2' }, { deviceClass: 'desktop' as const }, { categoryLeaf: 'UX.LAYOUT.CHROME' }, { anchor: 'button "Cancel" in main' }]) {
      expect(fingerprintOf({ ...base, ...over })).not.toBe(f);
    }
  });

  it('does not let one field bleed into the next', () => {
    expect(fingerprintOf({ ...base, productId: 'a', screenKey: 'bc' })).not.toBe(fingerprintOf({ ...base, productId: 'ab', screenKey: 'c' }));
  });

  it('makeFingerprinter fixes the capture and takes the leaf and anchor per observation', () => {
    const fp = makeFingerprinter({ productId: base.productId, screenKey: base.screenKey, deviceClass: base.deviceClass });
    expect(fp(base.categoryLeaf, base.anchor)).toBe(fingerprintOf(base));
  });
});
