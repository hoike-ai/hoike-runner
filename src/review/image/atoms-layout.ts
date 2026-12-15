import type { Box } from '../contracts/common.js';
import type { SeparatorKind } from '../contracts/block-map.js';
import type { RawLayout } from '../measure/result.js';
import type { BlockKind, DividerRun, Layout, LayoutBand, LayoutBlock } from './layout.js';
import { BLOCK_MAP_PARAMS as P } from './thresholds.js';

// The DOM basis. The bundle reports the first viewport's text lines, controls and media as boxes (`page/atoms.ts`); this builds the same `Layout`
// the pixel builder builds, with the same band and block rules (a band is a run of boxes with less than `bandGapPt` between them, a block a run with less
// than `blockGapPt`, or 0.6 of the line height, between them), so one set of composition checks serves both bases and the two can be compared.

interface Rect {
  box: Box;
  kind: 'text' | 'outlined' | 'filled' | 'icon' | 'media';
  control: boolean;
  name?: string;
  role?: string;
  destination?: string;
}

const r2 = (v: number): number => Math.round(v * 100) / 100;

const union = (rects: readonly { box: Box }[]): Box => {
  const x0 = Math.min(...rects.map((r) => r.box.x));
  const y0 = Math.min(...rects.map((r) => r.box.y));
  const x1 = Math.max(...rects.map((r) => r.box.x + r.box.w));
  const y1 = Math.max(...rects.map((r) => r.box.y + r.box.h));
  return { x: r2(x0), y: r2(y0), w: r2(x1 - x0), h: r2(y1 - y0) };
};

/** Rects whose vertical extents overlap by at least half of the smaller one share a line. */
function groupLines<T extends { box: Box }>(rects: readonly T[]): T[][] {
  const sorted = [...rects].sort((a, b) => a.box.y - b.box.y || a.box.x - b.box.x);
  const lines: Array<{ y0: number; y1: number; items: T[] }> = [];
  for (const r of sorted) {
    const top = r.box.y;
    const bottom = r.box.y + r.box.h;
    const line = lines.find((l) => Math.min(l.y1, bottom) - Math.max(l.y0, top) >= 0.5 * Math.min(l.y1 - l.y0, r.box.h));
    if (line === undefined) lines.push({ y0: top, y1: bottom, items: [r] });
    else {
      line.y0 = Math.min(line.y0, top);
      line.y1 = Math.max(line.y1, bottom);
      line.items.push(r);
    }
  }
  return lines.map((l) => l.items);
}

export interface AtomsLayoutSize {
  /** The viewport in CSS px: the screen the composition is judged on. */
  width: number;
  height: number;
}

export function layoutFromAtoms(raw: Pick<RawLayout, 'atoms' | 'dividers'>, size: AtomsLayoutSize): Layout {
  const rects: Rect[] = [];
  for (const a of raw.atoms) {
    if (!(a.w > 0 && a.h > 0) || a.y >= size.height) continue;
    const box = { x: a.x, y: a.y, w: a.w, h: a.h };
    if (a.k === 't') rects.push({ box, kind: 'text', control: false });
    else if (a.k === 'm') rects.push({ box, kind: 'media', control: false });
    else if (a.k === 'i') rects.push({ box, kind: 'icon', control: false });
    else rects.push({ box, kind: a.ct ?? 'text', control: true, ...(a.name !== undefined && a.name !== '' ? { name: a.name } : {}), ...(a.role !== undefined ? { role: a.role } : {}), ...(a.dest !== undefined && a.dest !== '' ? { destination: a.dest } : {}) });
  }
  rects.sort((a, b) => a.box.y - b.box.y || a.box.x - b.box.x);

  // Bands: boxes less than `bandGapPt` apart vertically.
  const runs: Rect[][] = [];
  let curEnd = -Infinity;
  for (const r of rects) {
    const last = runs[runs.length - 1];
    if (last !== undefined && r.box.y - curEnd < P.bandGapPt) {
      last.push(r);
      curEnd = Math.max(curEnd, r.box.y + r.box.h);
    } else {
      runs.push([r]);
      curEnd = r.box.y + r.box.h;
    }
  }

  const dividers: DividerRun[] = raw.dividers.filter((d) => d.y < size.height).map((d) => ({ y: r2(d.y), x0: r2(d.x0), x1: r2(d.x1) }));
  const bands: LayoutBand[] = [];
  for (const run of runs) {
    const index = bands.length;
    const text = run.filter((r) => r.kind === 'text' && !r.control);
    const lines = Math.max(1, groupLines(text).length);
    const bandBox = union(run);
    const gap = Math.max(P.blockGapPt, P.blockGapLineShare * (bandBox.h / lines));
    const byX = [...run].sort((a, b) => a.box.x - b.box.x);
    const groups: Rect[][] = [];
    let right = -Infinity;
    for (const r of byX) {
      const g = groups[groups.length - 1];
      if (g !== undefined && r.box.x - right < gap) {
        g.push(r);
        right = Math.max(right, r.box.x + r.box.w);
      } else {
        groups.push([r]);
        right = r.box.x + r.box.w;
      }
    }
    const blocks: LayoutBlock[] = groups.map((g) => {
      const box = union(g);
      const controls = g.filter((r) => r.control);
      let kind: BlockKind = 'text';
      if (g.length === 1) kind = g[0]!.kind;
      else if (g.every((r) => r.kind === 'icon')) kind = 'icon';
      const lone = g.length === 1 && g[0]!.control ? g[0]! : undefined;
      const textRects = g.filter((r) => r.kind === 'text');
      const lineBoxes = textRects.length > 0 ? groupLines(textRects).map((l) => union(l)) : [box];
      return {
        band: index,
        box,
        edges: { left: box.x, right: r2(box.x + box.w) },
        kind,
        ...(controls.length > 0 ? { control: true } : {}),
        ...(lone?.name !== undefined ? { name: lone.name } : {}),
        ...(lone?.role !== undefined ? { role: lone.role } : {}),
        ...(lone?.destination !== undefined ? { destination: lone.destination } : {}),
        lineBoxes,
      };
    });
    const prev = bands[bands.length - 1];
    let separator: SeparatorKind | undefined;
    if (prev !== undefined) {
      const top = prev.box.y + prev.box.h;
      separator = dividers.some((d) => d.y > top - 0.6 && d.y < bandBox.y + 0.6) ? 'divider' : 'background';
    }
    bands.push({ index, box: bandBox, ...(separator !== undefined ? { separator } : {}), blocks, lines });
  }

  return {
    width: r2(size.width),
    height: r2(size.height),
    scale: 1,
    background: '#ffffff',
    systemAreas: {},
    statusBarHeight: 0,
    homeIndicatorHeight: 0,
    bands,
    dividers,
  };
}
