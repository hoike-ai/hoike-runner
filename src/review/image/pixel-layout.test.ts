import { describe, expect, it } from 'vitest';
import { canvas, fillRect, photo, roundCorners, strokeRect, textLine } from './testkit.js';
import { defaultSystemAreas, detectBackground, layoutFromRaster } from './pixel-layout.js';
import { decodePng, encodePng } from './raster.js';
import { toBlockMap } from './layout.js';
import { blockMapVersion } from './thresholds.js';

// The block map from pixels, on drawn screens whose contents are known.

describe('layoutFromRaster', () => {
  it('finds bands separated by background runs, and the blocks of each band', () => {
    const c = canvas(390, 844, 3);
    textLine(c, 16, 100, 200, 14); // band 0: one block
    textLine(c, 16, 140, 150, 14); // band 1: a title and a trailing date, 40 pt apart
    textLine(c, 330, 140, 44, 14);
    const l = layoutFromRaster(c, { scale: 3, platform: 'web' });
    expect(l.bands.map((b) => b.blocks.length)).toEqual([1, 2]);
    expect(l.bands[0]!.box).toMatchObject({ x: 16, y: 100, h: 14 });
    expect(l.bands[1]!.blocks[1]!.box.x).toBeCloseTo(330, 0);
    expect(l.bands[1]!.separator).toBe('background');
    expect(l.bands[0]!.separator).toBeUndefined();
  });

  it('keeps lines of one paragraph in one band, and a gap of eight points apart', () => {
    const c = canvas(390, 400, 3);
    textLine(c, 16, 50, 300, 14);
    textLine(c, 16, 50 + 14 + 5, 280, 14); // 5 pt gap: the same band, two lines
    textLine(c, 16, 150, 300, 14); // 82 pt below: another band
    const l = layoutFromRaster(c, { scale: 3, platform: 'web' });
    expect(l.bands).toHaveLength(2);
    expect(l.bands[0]!.lines).toBe(2);
    expect(l.bands[1]!.lines).toBe(1);
  });

  it('splits two bands exactly at the gap threshold', () => {
    const near = canvas(390, 200, 2);
    textLine(near, 16, 40, 200, 14);
    textLine(near, 16, 40 + 14 + 7, 200, 14); // 7 pt blank: one band
    expect(layoutFromRaster(near, { scale: 2, platform: 'web' }).bands).toHaveLength(1);
    const far = canvas(390, 200, 2);
    textLine(far, 16, 40, 200, 14);
    textLine(far, 16, 40 + 14 + 9, 200, 14); // 9 pt blank: two bands
    expect(layoutFromRaster(far, { scale: 2, platform: 'web' }).bands).toHaveLength(2);
  });

  it('keeps words of a line in one block and splits blocks that are far apart', () => {
    const c = canvas(390, 120, 3);
    textLine(c, 16, 40, 200, 14); // words inside: gaps well under 12 pt
    textLine(c, 300, 40, 60, 14);
    const l = layoutFromRaster(c, { scale: 3, platform: 'web' });
    expect(l.bands[0]!.blocks).toHaveLength(2);
    expect(l.bands[0]!.blocks[0]!.box.w).toBeGreaterThan(190);
  });

  it('masks the status bar and the home indicator for an iOS screenshot, and not for the web', () => {
    const make = (): ReturnType<typeof canvas> => {
      const c = canvas(390, 844, 3);
      textLine(c, 100, 20, 150, 14); // clock, inside the 54 pt status bar
      textLine(c, 16, 100, 200, 14);
      fillRect(c, 130, 830, 130, 5, [20, 20, 20]); // home indicator
      return c;
    };
    const ios = layoutFromRaster(make(), { scale: 3, platform: 'ios' });
    expect(ios.statusBarHeight).toBe(54);
    expect(ios.homeIndicatorHeight).toBe(34);
    expect(ios.bands).toHaveLength(1);
    expect(ios.systemAreas.statusBar).toEqual({ x: 0, y: 0, w: 390, h: 54 });
    expect(ios.systemAreas.homeIndicator).toEqual({ x: 0, y: 810, w: 390, h: 34 });
    const web = layoutFromRaster(make(), { scale: 3, platform: 'web' });
    expect(web.statusBarHeight).toBe(0);
    expect(web.bands).toHaveLength(3);
    // The metadata overrides the defaults.
    expect(layoutFromRaster(make(), { scale: 3, platform: 'ios', statusBarHeight: 10, homeIndicatorHeight: 0 }).bands).toHaveLength(3);
  });

  it('defaults the system areas by platform and size', () => {
    expect(defaultSystemAreas('ios', 844)).toEqual({ statusBar: 54, homeIndicator: 34 });
    expect(defaultSystemAreas('ios', 667)).toEqual({ statusBar: 20, homeIndicator: 0 });
    expect(defaultSystemAreas('android', 800)).toEqual({ statusBar: 24, homeIndicator: 0 });
    expect(defaultSystemAreas('mock', 800)).toEqual({ statusBar: 0, homeIndicator: 0 });
  });

  it('treats transparent corners as background, not as ink', () => {
    const c = canvas(390, 844, 3);
    roundCorners(c, 40);
    textLine(c, 16, 300, 200, 14);
    const l = layoutFromRaster(c, { scale: 3, platform: 'web' });
    expect(l.bands).toHaveLength(1);
    expect(l.background).toBe('#ffffff');
  });

  it('finds a solid thin line as a divider and a separator, not as a band', () => {
    const c = canvas(390, 400, 3);
    textLine(c, 16, 60, 200, 14);
    fillRect(c, 0, 100, 390, 1, [228, 230, 221]); // a one-point hairline across the screen
    textLine(c, 16, 130, 200, 14);
    const l = layoutFromRaster(c, { scale: 3, platform: 'web' });
    expect(l.dividers).toEqual([{ y: 100, x0: 0, x1: 390 }]);
    expect(l.bands).toHaveLength(2);
    expect(l.bands[1]!.separator).toBe('divider');
  });

  it('finds an inset divider (a list separator) but not a short rule', () => {
    const c = canvas(390, 400, 3);
    textLine(c, 16, 60, 200, 14);
    fillRect(c, 16, 90, 358, 0.5, [220, 220, 220]);
    textLine(c, 16, 120, 200, 14);
    fillRect(c, 16, 160, 40, 0.5, [220, 220, 220]); // 40 pt: an underline, not a divider
    const l = layoutFromRaster(c, { scale: 3, platform: 'web' });
    expect(l.dividers).toHaveLength(1);
    expect(l.dividers[0]!.y).toBeCloseTo(90, 0);
  });

  it('works on a dark background and detects it', () => {
    const c = canvas(390, 400, 2, [18, 18, 20]);
    textLine(c, 16, 100, 200, 14, [235, 235, 240]);
    expect(detectBackground(c, 2).colour).toEqual({ r: 18, g: 18, b: 20 });
    const l = layoutFromRaster(c, { scale: 2, platform: 'web' });
    expect(l.background).toBe('#121214');
    expect(l.bands).toHaveLength(1);
  });

  it('ignores noise below the ink tolerance', () => {
    const c = canvas(390, 200, 2);
    fillRect(c, 0, 50, 390, 30, [250, 250, 250]); // a 5-level tint is not ink
    textLine(c, 16, 120, 200, 14);
    expect(layoutFromRaster(c, { scale: 2, platform: 'web' }).bands).toHaveLength(1);
  });

  it('classifies a bordered box, a solid fill, a photograph, a small glyph and text', () => {
    const c = canvas(390, 600, 3);
    strokeRect(c, 16, 60, 140, 44, [200, 200, 190], 1); // an outlined button
    textLine(c, 40, 76, 90, 12); // its label
    fillRect(c, 16, 140, 160, 44, [20, 110, 90]); // a filled button
    textLine(c, 40, 156, 90, 12, [255, 255, 255]);
    photo(c, 16, 220, 358, 120);
    fillRect(c, 16, 380, 18, 18, [60, 60, 60]); // an icon
    textLine(c, 16, 440, 250, 14);
    const l = layoutFromRaster(c, { scale: 3, platform: 'web' });
    expect(l.bands.map((b) => b.blocks[0]!.kind)).toEqual(['outlined', 'filled', 'media', 'icon', 'text']);
  });

  it('reads a screenshot at scale 1 and 2 the same as at 3', () => {
    const draw = (scale: number): ReturnType<typeof layoutFromRaster> => {
      const c = canvas(390, 500, scale);
      textLine(c, 16, 100, 220, 14);
      strokeRect(c, 16, 160, 140, 44, [190, 190, 190], 1);
      textLine(c, 16, 260, 200, 14);
      textLine(c, 320, 260, 54, 14);
      return layoutFromRaster(c, { scale, platform: 'web' });
    };
    for (const s of [1, 2, 3]) {
      const l = draw(s);
      expect(l.bands.map((b) => b.blocks.length), `scale ${String(s)}`).toEqual([1, 1, 2]);
      expect(l.bands[1]!.blocks[0]!.kind, `scale ${String(s)}`).toBe('outlined');
      expect(l.bands[1]!.box.w, `scale ${String(s)}`).toBeCloseTo(140, -1);
    }
  });

  it('returns no bands for a blank screen', () => {
    const l = layoutFromRaster(canvas(390, 844, 3), { scale: 3, platform: 'ios' });
    expect(l.bands).toEqual([]);
    expect(l.dividers).toEqual([]);
  });

  it('is deterministic, and the contract block map says which algorithm made it', () => {
    const c = canvas(390, 300, 3);
    textLine(c, 16, 100, 200, 14);
    const a = toBlockMap(layoutFromRaster(c, { scale: 3, platform: 'web' }));
    const b = toBlockMap(layoutFromRaster(c, { scale: 3, platform: 'web' }));
    expect(a).toEqual(b);
    expect(a.format).toBe('hoike-block-map/1');
    expect(a.algorithm).toBe(blockMapVersion());
    expect(a.algorithm).toMatch(/^hoike-blocks@[0-9a-f]{8}$/);
    expect(a.blocks[0]!.edges).toEqual({ left: a.blocks[0]!.box.x, right: a.blocks[0]!.box.x + a.blocks[0]!.box.w });
  });
});

describe('raster', () => {
  it('round-trips a PNG', () => {
    const c = canvas(20, 10, 2);
    fillRect(c, 2, 2, 4, 4, [200, 10, 10]);
    const back = decodePng(encodePng(c));
    expect(back.width).toBe(40);
    expect(back.height).toBe(20);
    expect(Array.from(back.data.slice((5 * 40 + 5) * 4, (5 * 40 + 5) * 4 + 4))).toEqual([200, 10, 10, 255]);
  });

  it('refuses bytes that are not a PNG', () => {
    expect(() => decodePng(new Uint8Array([1, 2, 3, 4]))).toThrow();
  });
});
