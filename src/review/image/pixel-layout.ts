import type { Platform } from '../contracts/common.js';
import type { SeparatorKind } from '../contracts/block-map.js';
import type { Box } from '../contracts/common.js';
import type { RasterImage } from './raster.js';
import type { BlockKind, DividerRun, Layout, LayoutBand, LayoutBlock } from './layout.js';
import { BLOCK_MAP_PARAMS as P } from './thresholds.js';

// The image block map. From the decoded pixels it finds the background colour, masks the platform's system areas, and segments what is left
// into horizontal bands (separated by background runs or one-pixel dividers) and each band into blocks. It reads no text (no OCR) and guesses nothing
// about meaning: a block is ink in a box, with a coarse kind (a bordered box, a solid fill, a small glyph, a photograph, or text).

export interface PixelLayoutOptions {
  /** Device pixels per point (3 for an iPhone screenshot of 1170 px at 390 pt). */
  scale: number;
  platform: Platform;
  /** Points. The platform's default when absent. */
  statusBarHeight?: number;
  homeIndicatorHeight?: number;
}

/** The status bar and home indicator an image of this platform and size has when the metadata does not say (points). */
export function defaultSystemAreas(platform: Platform, heightPt: number): { statusBar: number; homeIndicator: number } {
  if (platform === 'ios') {
    const d = P.defaults.ios;
    const notched = heightPt >= d.notchedMinHeight;
    return { statusBar: notched ? d.notchedStatusBar : d.plainStatusBar, homeIndicator: notched ? d.notchedHomeIndicator : 0 };
  }
  if (platform === 'android') return { statusBar: P.defaults.android.statusBar, homeIndicator: P.defaults.android.homeIndicator };
  return { statusBar: 0, homeIndicator: 0 };
}

const r2 = (v: number): number => Math.round(v * 100) / 100;
const hex = (n: number): string => n.toString(16).padStart(2, '0');

interface Colour {
  r: number;
  g: number;
  b: number;
}

/** The colour most of the (opaque) pixels have: the screen's background. A photograph or a gradient has no such colour; the share says how sure it is. */
export function detectBackground(img: RasterImage, scale: number): { colour: Colour; share: number } {
  const step = Math.max(1, Math.round(scale));
  const counts = new Map<number, number>();
  let total = 0;
  for (let y = 0; y < img.height; y += step) {
    for (let x = 0; x < img.width; x += step) {
      const i = (y * img.width + x) * 4;
      if (img.data[i + 3]! < P.minAlpha) continue;
      const key = (img.data[i]! << 16) | (img.data[i + 1]! << 8) | img.data[i + 2]!;
      counts.set(key, (counts.get(key) ?? 0) + 1);
      total++;
    }
  }
  let best = 0xffffff;
  let bestN = -1;
  for (const [k, n] of counts) {
    if (n > bestN) {
      best = k;
      bestN = n;
    }
  }
  return { colour: { r: (best >> 16) & 255, g: (best >> 8) & 255, b: best & 255 }, share: total > 0 ? bestN / total : 0 };
}

export function layoutFromRaster(img: RasterImage, opts: PixelLayoutOptions): Layout {
  const { width: W, height: H, data } = img;
  const s = opts.scale > 0 ? opts.scale : 1;
  const widthPt = W / s;
  const heightPt = H / s;
  const sys = defaultSystemAreas(opts.platform, heightPt);
  const statusBarPt = opts.statusBarHeight ?? sys.statusBar;
  const homePt = opts.homeIndicatorHeight ?? sys.homeIndicator;
  const yStart = Math.min(H, Math.max(0, Math.round(statusBarPt * s)));
  const yEnd = Math.max(yStart, H - Math.round(homePt * s));

  const bg = detectBackground(img, s).colour;
  const tol = P.inkTolerance;
  const isInk = (i: number): boolean =>
    data[i + 3]! >= P.minAlpha && (Math.abs(data[i]! - bg.r) > tol || Math.abs(data[i + 1]! - bg.g) > tol || Math.abs(data[i + 2]! - bg.b) > tol);

  // 1. Per-row ink: how many pixels, and from where to where.
  const rowInk = new Int32Array(H);
  const rowMin = new Int32Array(H).fill(W);
  const rowMax = new Int32Array(H).fill(-1);
  for (let y = yStart; y < yEnd; y++) {
    let n = 0;
    let lo = W;
    let hi = -1;
    const base = y * W * 4;
    for (let x = 0; x < W; x++) {
      if (isInk(base + x * 4)) {
        n++;
        if (x < lo) lo = x;
        hi = x;
      }
    }
    rowInk[y] = n;
    rowMin[y] = lo;
    rowMax[y] = hi;
  }
  const hasInk = (y: number): boolean => rowInk[y]! >= P.minRowInk;

  // 2. Dividers: a solid thin line across most of the width. They are boundaries, not content.
  const dividerRow = new Uint8Array(H);
  const dividers: DividerRun[] = [];
  const dividerMaxPx = Math.max(2, Math.ceil(P.dividerMaxHeightPt * s));
  for (let y = yStart; y < yEnd; ) {
    if (!hasInk(y)) {
      y++;
      continue;
    }
    let y1 = y;
    while (y1 + 1 < yEnd && hasInk(y1 + 1)) y1++;
    const h = y1 - y + 1;
    if (h <= dividerMaxPx) {
      let lo = W;
      let hi = -1;
      let n = 0;
      for (let k = y; k <= y1; k++) {
        lo = Math.min(lo, rowMin[k]!);
        hi = Math.max(hi, rowMax[k]!);
        n += rowInk[k]!;
      }
      const span = hi - lo + 1;
      if (span >= W * P.dividerMinWidthShare && n / (span * h) >= P.dividerMinFill) {
        for (let k = y; k <= y1; k++) dividerRow[k] = 1;
        dividers.push({ y: r2(y / s), x0: r2(lo / s), x1: r2((hi + 1) / s) });
      }
    }
    y = y1 + 1;
  }
  const content = (y: number): boolean => hasInk(y) && dividerRow[y] === 0;

  // 3. Bands: runs of content rows, joined across blank gaps shorter than `bandGapPt`.
  const bandGapPx = Math.max(1, Math.ceil(P.bandGapPt * s));
  const runs: Array<{ y0: number; y1: number }> = [];
  for (let y = yStart; y < yEnd; ) {
    if (!content(y)) {
      y++;
      continue;
    }
    let last = y;
    let next = y + 1;
    for (;;) {
      while (next < yEnd && !content(next)) next++;
      if (next >= yEnd || next - last - 1 >= bandGapPx) break;
      last = next;
      next = last + 1;
    }
    runs.push({ y0: y, y1: last });
    y = last + 1;
  }

  // 4. Blocks of each band.
  const baseBlockGapPx = Math.max(1, Math.ceil(P.blockGapPt * s));
  const lineGapPx = Math.max(1, Math.ceil(P.lineGapPt * s));
  const bands: LayoutBand[] = [];
  const colInk = new Uint8Array(W);
  for (const run of runs) {
    colInk.fill(0);
    for (let y = run.y0; y <= run.y1; y++) {
      if (dividerRow[y] === 1) continue;
      const base = y * W * 4;
      for (let x = 0; x < W; x++) if (colInk[x] === 0 && isInk(base + x * 4)) colInk[x] = 1;
    }
    // The gap that splits blocks grows with the text: the space between the words of a large title is wider than between the words of a row.
    let bandLines = 0;
    let blank = lineGapPx;
    for (let y = run.y0; y <= run.y1; y++) {
      if (content(y)) {
        if (blank >= lineGapPx) bandLines++;
        blank = 0;
      } else blank++;
    }
    const lineHeightPx = (run.y1 - run.y0 + 1) / Math.max(1, bandLines);
    const blockGapPx = Math.max(baseBlockGapPx, Math.ceil(P.blockGapLineShare * lineHeightPx));
    const spans: Array<{ x0: number; x1: number }> = [];
    for (let x = 0; x < W; ) {
      if (colInk[x] === 0) {
        x++;
        continue;
      }
      let last = x;
      let next = x + 1;
      for (;;) {
        while (next < W && colInk[next] === 0) next++;
        if (next >= W || next - last - 1 >= blockGapPx) break;
        last = next;
        next = last + 1;
      }
      spans.push({ x0: x, x1: last });
      x = last + 1;
    }
    const index = bands.length;
    const blocks: LayoutBlock[] = spans.map((sp) => classifyBlock(img, isInk, sp.x0, sp.x1, run.y0, run.y1, dividerRow, s, index, lineGapPx));
    if (blocks.length === 0) continue;
    const lines = bandLines;
    const x0 = Math.min(...blocks.map((b) => b.box.x));
    const x1 = Math.max(...blocks.map((b) => b.box.x + b.box.w));
    const y0 = Math.min(...blocks.map((b) => b.box.y));
    const y1 = Math.max(...blocks.map((b) => b.box.y + b.box.h));
    const box: Box = { x: r2(x0), y: r2(y0), w: r2(x1 - x0), h: r2(y1 - y0) };
    const prev = bands[bands.length - 1];
    let separator: SeparatorKind | undefined;
    if (prev !== undefined) {
      const top = prev.box.y + prev.box.h;
      separator = dividers.some((d) => d.y > top - 0.01 && d.y < box.y + 0.01) ? 'divider' : 'background';
    }
    bands.push({ index, box, ...(separator !== undefined ? { separator } : {}), blocks, lines: Math.max(1, lines) });
  }

  return {
    width: r2(widthPt),
    height: r2(heightPt),
    scale: s,
    background: `#${hex(bg.r)}${hex(bg.g)}${hex(bg.b)}`,
    systemAreas: {
      ...(statusBarPt > 0 ? { statusBar: { x: 0, y: 0, w: r2(widthPt), h: r2(statusBarPt) } } : {}),
      ...(homePt > 0 ? { homeIndicator: { x: 0, y: r2(heightPt - homePt), w: r2(widthPt), h: r2(homePt) } } : {}),
    },
    statusBarHeight: statusBarPt,
    homeIndicatorHeight: homePt,
    bands,
    dividers,
  };
}

/** Where a block's ink really is (the tight box inside the band's rows and the block's columns), and what it looks like. */
function classifyBlock(
  img: RasterImage,
  isInk: (i: number) => boolean,
  x0: number,
  x1: number,
  y0: number,
  y1: number,
  dividerRow: Uint8Array,
  s: number,
  band: number,
  lineGapPx: number,
): LayoutBlock {
  const W = img.width;
  let top = y1;
  let bottom = y0;
  let n = 0;
  const bins = new Map<number, number>();
  // Per row: how much ink and from where to where, for the block's lines.
  const rowCount = y1 - y0 + 1;
  const rInk = new Int32Array(rowCount);
  const rMin = new Int32Array(rowCount).fill(W);
  const rMax = new Int32Array(rowCount).fill(-1);
  for (let y = y0; y <= y1; y++) {
    if (dividerRow[y] === 1) continue;
    const base = y * W * 4;
    for (let x = x0; x <= x1; x++) {
      const i = base + x * 4;
      if (!isInk(i)) continue;
      n++;
      rInk[y - y0]!++;
      if (x < rMin[y - y0]!) rMin[y - y0] = x;
      rMax[y - y0] = x;
      if (y < top) top = y;
      if (y > bottom) bottom = y;
      const key = ((img.data[i]! >> 3) << 10) | ((img.data[i + 1]! >> 3) << 5) | (img.data[i + 2]! >> 3);
      bins.set(key, (bins.get(key) ?? 0) + 1);
    }
  }
  if (n === 0) {
    top = y0;
    bottom = y0;
  }
  const w = x1 - x0 + 1;
  const h = bottom - top + 1;
  const wPt = w / s;
  const hPt = h / s;
  const fill = n / (w * h);
  let dominant = 0;
  for (const c of bins.values()) dominant = Math.max(dominant, c);
  const dominantShare = n > 0 ? dominant / n : 0;

  let kind: BlockKind = 'text';
  if (hPt >= 16 && wPt >= hPt * 1.2 && fill < 0.5 && hasBorder(img, isInk, x0, x1, top, bottom, s)) kind = 'outlined';
  else if (hPt >= 16 && wPt >= 24 && fill >= 0.55 && dominantShare >= 0.7) kind = 'filled';
  else if (wPt >= 40 && hPt >= 40 && fill >= 0.6) kind = 'media';
  else if (wPt <= 48 && hPt <= 48 && hPt >= 8 && wPt / hPt >= 0.5 && wPt / hPt <= 2) kind = 'icon';

  const box: Box = { x: r2(x0 / s), y: r2(top / s), w: r2(w / s), h: r2(h / s) };

  // The block's lines of text: runs of ink rows split by a blank stretch of `lineGapPx` or more.
  const lineBoxes: Box[] = [];
  for (let k = 0; k < rowCount; ) {
    if (rInk[k]! < P.minRowInk) {
      k++;
      continue;
    }
    let last = k;
    let next = k + 1;
    for (;;) {
      while (next < rowCount && rInk[next]! < P.minRowInk) next++;
      if (next >= rowCount || next - last - 1 >= lineGapPx) break;
      last = next;
      next = last + 1;
    }
    let lo = W;
    let hi = -1;
    for (let j = k; j <= last; j++) {
      if (rInk[j]! < P.minRowInk) continue;
      lo = Math.min(lo, rMin[j]!);
      hi = Math.max(hi, rMax[j]!);
    }
    lineBoxes.push({ x: r2(lo / s), y: r2((y0 + k) / s), w: r2((hi - lo + 1) / s), h: r2((last - k + 1) / s) });
    k = last + 1;
  }
  return { band, box, edges: { left: box.x, right: r2(box.x + box.w) }, kind, lineBoxes };
}

/** A bordered box: a long solid line along the top and along the bottom edge (the straight part, clear of the rounded corners). */
function hasBorder(img: RasterImage, isInk: (i: number) => boolean, x0: number, x1: number, top: number, bottom: number, s: number): boolean {
  const W = img.width;
  const h = bottom - top + 1;
  const inset = Math.round(h * 0.35);
  const from = x0 + inset;
  const to = x1 - inset;
  if (to - from < 8) return false;
  const thick = Math.max(2, Math.ceil(s * 0.5) + 1);
  const coverage = (y: number): number => {
    let n = 0;
    for (let x = from; x <= to; x++) if (isInk(y * W * 4 + x * 4)) n++;
    return n / (to - from + 1);
  };
  let topBest = 0;
  let bottomBest = 0;
  for (let k = 0; k < thick; k++) {
    topBest = Math.max(topBest, coverage(top + k));
    bottomBest = Math.max(bottomBest, coverage(bottom - k));
  }
  return topBest >= 0.85 && bottomBest >= 0.85;
}
