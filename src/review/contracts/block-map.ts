import type { Box } from './common.js';

// The image-level analysis. Computed from the decoded pixels, with no OCR and no guessing about meaning. The same map is computed for
// Hoʻike's own captures so the composition checks have a DOM basis and an image basis that can be compared.

export const SEPARATOR_KINDS = ['background', 'divider'] as const;
/** What sets a band off from the one above: a run of background colour, or a one-pixel divider line. */
export type SeparatorKind = (typeof SEPARATOR_KINDS)[number];

export interface Band {
  /** 0-based from the top, below the system status bar. */
  index: number;
  box: Box;
  /** What separates it from the band above (the first band has none). */
  separator?: SeparatorKind;
}

export interface Block {
  /** The band's index. */
  band: number;
  box: Box;
  /** The block's left and right edges in the same unit as the box (CSS px or points). Equal to `box.x` and `box.x + box.w`; kept for the alignment check's clusters. */
  edges: { left: number; right: number };
}

export interface BlockMap {
  format: 'hoike-block-map/1';
  /** The algorithm and its version, so a change to it is visible: `hoike-blocks@<hash8>`. */
  algorithm: string;
  /** The image's size in CSS px or points (pixels divided by `scale`). */
  width: number;
  height: number;
  scale: number;
  /** The background colour the bands are separated by, `#rrggbb`. */
  background: string;
  /** The platform's system areas, masked before analysis: from the metadata, else the platform's defaults. */
  systemAreas: { statusBar?: Box; homeIndicator?: Box };
  bands: Band[];
  blocks: Block[];
  /** The content column's left and right edges, when the map found one. */
  contentColumn?: { left: number; right: number };
}
