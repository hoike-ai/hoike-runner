import type { RasterImage } from './raster.js';

// Drawing helpers for tests: a synthetic screenshot in points, rendered at a scale, so a test states what is on the screen and the block map is asked what it
// sees. Colours are `[r, g, b]`. Nothing here is used by production code.

export type Rgb = readonly [number, number, number];

export interface Canvas extends RasterImage {
  scale: number;
}

export function canvas(widthPt: number, heightPt: number, scale: number, bg: Rgb = [255, 255, 255]): Canvas {
  const width = Math.round(widthPt * scale);
  const height = Math.round(heightPt * scale);
  const data = new Uint8Array(width * height * 4);
  for (let i = 0; i < width * height; i++) {
    data[i * 4] = bg[0];
    data[i * 4 + 1] = bg[1];
    data[i * 4 + 2] = bg[2];
    data[i * 4 + 3] = 255;
  }
  return { width, height, data, scale };
}

export function fillRect(c: Canvas, x: number, y: number, w: number, h: number, rgb: Rgb): void {
  const x0 = Math.max(0, Math.round(x * c.scale));
  const y0 = Math.max(0, Math.round(y * c.scale));
  const x1 = Math.min(c.width, Math.round((x + w) * c.scale));
  const y1 = Math.min(c.height, Math.round((y + h) * c.scale));
  for (let py = y0; py < y1; py++) {
    for (let px = x0; px < x1; px++) {
      const i = (py * c.width + px) * 4;
      c.data[i] = rgb[0];
      c.data[i + 1] = rgb[1];
      c.data[i + 2] = rgb[2];
      c.data[i + 3] = 255;
    }
  }
}

/** A border of `thick` points, no fill. */
export function strokeRect(c: Canvas, x: number, y: number, w: number, h: number, rgb: Rgb, thick = 1): void {
  fillRect(c, x, y, w, thick, rgb);
  fillRect(c, x, y + h - thick, w, thick, rgb);
  fillRect(c, x, y, thick, h, rgb);
  fillRect(c, x + w - thick, y, thick, h, rgb);
}

/**
 * Something that reads as one line of text: glyphs of two stems each (so ink fills about a third of the line, as real text does), small gaps between glyphs
 * and word gaps well under the block gap, `h` points tall and `w` points wide (the last glyph ends on the right edge).
 */
export function textLine(c: Canvas, x: number, y: number, w: number, h: number, rgb: Rgb = [30, 30, 30]): void {
  const glyph = Math.max(1, h * 0.55);
  const stem = Math.max(0.5, h * 0.12);
  const gap = Math.max(0.5, h * 0.18);
  let cx = x;
  let n = 0;
  while (cx + glyph <= x + w + 0.01) {
    fillRect(c, cx, y, stem, h, rgb);
    fillRect(c, cx + glyph - stem, y, stem, h, rgb);
    fillRect(c, cx, y + h * 0.4, glyph, stem, rgb);
    cx += glyph + gap;
    n++;
    if (n % 6 === 0) cx += h * 0.35; // a word gap
  }
}

/** A glyph-sized icon drawn as an outline (a solid square would read as a filled button). */
export function icon(c: Canvas, x: number, y: number, w: number, h: number, rgb: Rgb = [60, 60, 60]): void {
  strokeRect(c, x, y, w, h, rgb, 1);
  fillRect(c, x + w * 0.3, y + h * 0.45, w * 0.4, 1, rgb);
}

/** A photograph stand-in: deterministic noisy colour over a box. */
export function photo(c: Canvas, x: number, y: number, w: number, h: number): void {
  let seed = 7;
  const rnd = (): number => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    return seed / 0x7fffffff;
  };
  const cell = 4 / c.scale;
  for (let py = 0; py < h; py += cell) {
    for (let px = 0; px < w; px += cell) fillRect(c, x + px, y + py, cell, cell, [Math.floor(40 + rnd() * 180), Math.floor(40 + rnd() * 180), Math.floor(40 + rnd() * 180)]);
  }
}

/** Makes the four corners fully transparent, as a device screenshot has (rounded corners with alpha 0). */
export function roundCorners(c: Canvas, radiusPt: number): void {
  const r = Math.round(radiusPt * c.scale);
  const clear = (px: number, py: number): void => {
    const i = (py * c.width + px) * 4;
    c.data[i] = 0;
    c.data[i + 1] = 0;
    c.data[i + 2] = 0;
    c.data[i + 3] = 0;
  };
  for (let dy = 0; dy < r; dy++) {
    for (let dx = 0; dx < r; dx++) {
      if ((r - dx) * (r - dx) + (r - dy) * (r - dy) > r * r) {
        clear(dx, dy);
        clear(c.width - 1 - dx, dy);
        clear(dx, c.height - 1 - dy);
        clear(c.width - 1 - dx, c.height - 1 - dy);
      }
    }
  }
}
