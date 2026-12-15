import type { Layout, LayoutBand, LayoutBlock } from './layout.js';
import { BLOCK_MAP_PARAMS as P } from './thresholds.js';

// What the composition checks share: clusters of edges, the content column and the repeating group of rows (the list), which is where "content" begins.

export interface Cluster {
  /** The median of the members. */
  center: number;
  min: number;
  max: number;
  count: number;
}

/** One-dimensional clusters: sorted values within `tol` of the previous member are one cluster. */
export function cluster1d(values: readonly number[], tol: number): Cluster[] {
  const sorted = [...values].sort((a, b) => a - b);
  const out: Cluster[] = [];
  let cur: number[] = [];
  const close = (): void => {
    if (cur.length === 0) return;
    const mid = Math.floor(cur.length / 2);
    const center = cur.length % 2 === 1 ? cur[mid]! : (cur[mid - 1]! + cur[mid]!) / 2;
    out.push({ center: Math.round(center * 100) / 100, min: cur[0]!, max: cur[cur.length - 1]!, count: cur.length });
    cur = [];
  };
  for (const v of sorted) {
    if (cur.length > 0 && v - cur[cur.length - 1]! > tol) close();
    cur.push(v);
  }
  close();
  return out;
}

export const median = (xs: readonly number[]): number => {
  if (xs.length === 0) return 0;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 === 1 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
};

const allBlocks = (layout: Layout): LayoutBlock[] => layout.bands.flatMap((b) => b.blocks);

/** Centred content (equal, generous margins, not full width) takes no part in the edge clusters: it has no edge to share. */
export function isCentred(b: LayoutBlock, width: number): boolean {
  const left = b.edges.left;
  const right = width - b.edges.right;
  return Math.abs(left - right) <= P.centredSlackPt && left >= P.centredMinMarginPt;
}

export const isFullBleed = (b: LayoutBlock, width: number): boolean => b.box.w >= width * P.fullBleedShare;

/** The blocks that have edges worth comparing: not full-bleed, not centred. */
export function edgeBlocks(layout: Layout): LayoutBlock[] {
  return allBlocks(layout).filter((b) => !isFullBleed(b, layout.width) && !isCentred(b, layout.width));
}

/** The leading edges (blocks that start on the left half) and the trailing edges (blocks that end in the trailing zone). */
export function edgeValues(layout: Layout): { left: number[]; right: number[] } {
  const blocks = edgeBlocks(layout);
  return {
    left: blocks.filter((b) => b.edges.left < layout.width / 2).map((b) => b.edges.left),
    right: blocks.filter((b) => b.edges.right >= layout.width - P.trailingZonePt).map((b) => b.edges.right),
  };
}

/** The content column: the leading edge most blocks share, and the trailing edge most trailing blocks share (else the mirror of the leading one). */
export function contentColumn(layout: Layout, clusterPt: number): { left: number; right: number } | undefined {
  const e = edgeValues(layout);
  const lefts = cluster1d(e.left, clusterPt);
  if (lefts.length === 0) return undefined;
  const left = lefts.reduce((a, b) => (b.count > a.count || (b.count === a.count && b.center < a.center) ? b : a));
  const rights = cluster1d(e.right, clusterPt);
  const right = rights.length > 0 ? rights.reduce((a, b) => (b.count > a.count || (b.count === a.count && b.center > a.center) ? b : a)).center : layout.width - left.center;
  return { left: left.center, right };
}

/** A band's left edge: its first block's. */
const bandLeft = (b: LayoutBand): number => b.blocks[0]?.edges.left ?? b.box.x;

/**
 * Two bands that could be neighbouring rows of one list: about the same height, the same number of blocks, the same left edge, and (when there is a
 * trailing block) the same right edge. A navigation bar and the large title under it can match on height and left edge; they differ in what sits at
 * the trailing end, which is what keeps them from being read as two rows.
 */
export function similarRows(a: LayoutBand, b: LayoutBand): boolean {
  if (a.blocks.length === 0 || b.blocks.length === 0) return false;
  const ha = a.box.h;
  const hb = b.box.h;
  const heightOk = Math.abs(ha - hb) <= P.rowHeightSlackPt || Math.max(ha, hb) / Math.max(1e-6, Math.min(ha, hb)) <= P.rowHeightRatio;
  if (!heightOk || Math.abs(bandLeft(a) - bandLeft(b)) > P.rowLeftSlackPt) return false;
  if (a.blocks.length !== b.blocks.length) {
    // A row whose title and trailing meta are set so close that they read as one block still belongs to the list: one block that reaches the trailing edge
    // another row's meta ends at. (`hk:trailing-meta-gap` flags it.)
    const one = a.blocks.length === 1 && b.blocks.length === 2 ? a : b.blocks.length === 1 && a.blocks.length === 2 ? b : undefined;
    const two = one === a ? b : a;
    return one !== undefined && Math.abs(one.blocks[0]!.edges.right - two.blocks[1]!.edges.right) <= P.rowRightSlackPt;
  }
  if (a.blocks.length < 2) return true;
  const ra = a.blocks[a.blocks.length - 1]!.edges.right;
  const rb = b.blocks[b.blocks.length - 1]!.edges.right;
  return Math.abs(ra - rb) <= P.rowRightSlackPt;
}

export interface RowGroup {
  /** The index of its first band: everything above it is header chrome. */
  start: number;
  end: number;
  rows: LayoutBand[];
}

/**
 * The first run of two or more neighbouring bands that look alike: the rows of a list. Its first band is where "content" begins. A screen with no
 * such run (a form, a detail page, an article) has no group, and the checks that need one say so instead of guessing.
 */
export function findRowGroup(layout: Layout): RowGroup | undefined {
  const bands = layout.bands;
  for (let i = 0; i + 1 < bands.length; i++) {
    if (!similarRows(bands[i]!, bands[i + 1]!)) continue;
    let end = i + 1;
    while (end + 1 < bands.length && similarRows(bands[end]!, bands[end + 1]!)) end++;
    return { start: i, end, rows: bands.slice(i, end + 1) };
  }
  return undefined;
}
