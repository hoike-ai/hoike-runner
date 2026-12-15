import type { Box } from '../contracts/common.js';
import type { Band, BlockMap, SeparatorKind } from '../contracts/block-map.js';
import { blockMapVersion } from './thresholds.js';

// The layout the composition checks run on. It has two builders: `layoutFromRaster` (decoded pixels: any supplied screenshot, and the screenshot
// of a captured page) and `layoutFromAtoms` (the boxes of a captured page's text, controls and media, `src/review/measure/atoms.ts`). Both give the
// same shape, so every composition check has a DOM basis and an image basis and the two can be compared. Units are points (a native screenshot) or CSS px.

/**
 * What a block is, as far as the pixels or the DOM can tell. `outlined` and `filled` are button-like containers (a border all round, a solid fill);
 * `icon` is a small near-square glyph; `media` a photograph or a large dense area; everything else is `text`.
 */
export const BLOCK_KINDS = ['text', 'outlined', 'filled', 'icon', 'media'] as const;
export type BlockKind = (typeof BLOCK_KINDS)[number];

export interface LayoutBlock {
  /** The band's index. */
  band: number;
  box: Box;
  edges: { left: number; right: number };
  kind: BlockKind;
  /** DOM basis: the block is a control (a link, a button, an input), whatever it looks like. On the image basis a control is `outlined` or `filled`. */
  control?: boolean;
  /**
   * The lines of text the block holds, each a tight box, top to bottom. A one-line block has one. `hk:trailing-meta-gap` measures the title on the line a
   * trailing date sits on, not the widest line of a two-line row.
   */
  lineBoxes?: Box[];
  /** DOM basis and an elements dump: what the control is called and where it goes. */
  name?: string;
  role?: string;
  destination?: string;
}

export interface LayoutBand {
  index: number;
  box: Box;
  /** What sets it off from the band above (absent on the first band). */
  separator?: SeparatorKind;
  blocks: LayoutBlock[];
  /** Text lines in the band: 1 for a row of a title and its date, 2 for a title and a preview. */
  lines: number;
}

/** A solid thin horizontal line: a divider, or a row separator. */
export interface DividerRun {
  y: number;
  x0: number;
  x1: number;
}

export interface Layout {
  /** The size of the analysed screen in points or CSS px. */
  width: number;
  height: number;
  /** Device pixels per point of the source image (1 for a DOM basis). */
  scale: number;
  /** `#rrggbb`. */
  background: string;
  systemAreas: { statusBar?: Box; homeIndicator?: Box };
  statusBarHeight: number;
  homeIndicatorHeight: number;
  bands: LayoutBand[];
  dividers: DividerRun[];
}

/** A block is a control when the DOM says so, or when its pixels look like a button (a border all round, a solid fill). */
export function isControlLike(b: LayoutBlock): boolean {
  return b.control === true || b.kind === 'outlined' || b.kind === 'filled';
}

/** A button-like container: what `hk:lonely-control` looks for (a text link alone on its line is common and fine, an icon alone is a bar, not a lonely control). */
export function isContainedControl(b: LayoutBlock): boolean {
  return b.kind === 'outlined' || b.kind === 'filled';
}

const r2 = (v: number): number => Math.round(v * 100) / 100;

/** The contract's block map from a layout: the boxes, bands and edges, with the algorithm's version. */
export function toBlockMap(layout: Layout): BlockMap {
  const bands: Band[] = layout.bands.map((b) => ({ index: b.index, box: roundBox(b.box), ...(b.separator !== undefined ? { separator: b.separator } : {}) }));
  const blocks = layout.bands.flatMap((b) => b.blocks.map((k) => ({ band: k.band, box: roundBox(k.box), edges: { left: r2(k.edges.left), right: r2(k.edges.right) } })));
  const map: BlockMap = {
    format: 'hoike-block-map/1',
    algorithm: blockMapVersion(),
    width: r2(layout.width),
    height: r2(layout.height),
    scale: layout.scale,
    background: layout.background,
    systemAreas: {
      ...(layout.systemAreas.statusBar ? { statusBar: roundBox(layout.systemAreas.statusBar) } : {}),
      ...(layout.systemAreas.homeIndicator ? { homeIndicator: roundBox(layout.systemAreas.homeIndicator) } : {}),
    },
    bands,
    blocks,
  };
  return map;
}

export function roundBox(b: Box): Box {
  return { x: r2(b.x), y: r2(b.y), w: r2(b.w), h: r2(b.h) };
}
