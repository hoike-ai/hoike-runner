import { createHash } from 'node:crypto';

// The composition checks' thresholds are data on each check (`rubric/checks.json`), and these are the defaults the code carries so a
// check runs without the rubric (tests, a supplied image analysed before the rubric loads). The names are the ones `checks.json` uses; a caller may
// pass its own values through `CompositionOptions.thresholds`, and a field it leaves out keeps the default.

export interface CompositionThresholds {
  /** `hk:header-bands`: this many bands or more above the first content block is a signal. */
  signalBands: number;
  /** `hk:chrome-share` on a phone: above this share of the screen (below the status bar) is a signal, above `phoneStrong` a strong one. */
  phoneSignal: number;
  phoneStrong: number;
  /** `hk:edge-alignment`: edges within this many points are one; more than `maxLeftEdges` left edges is a signal; two edges `nearMissMinPt` to `nearMissMaxPt` apart are a near miss. */
  clusterPt: number;
  maxLeftEdges: number;
  nearMissMinPt: number;
  nearMissMaxPt: number;
  /** `hk:lonely-control`: a control alone in its band and narrower than this share of the content column. */
  maxColumnShare: number;
  /** `hk:trailing-meta-gap`: the narrowest width the title must still fit at (points or CSS px). */
  narrowestWidth: number;
  /** `hk:dead-space`: a list of this many items or fewer over more than `emptyShare` empty screen with no action below is a signal. */
  sparseItems: number;
  emptyShare: number;
}

export const DEFAULT_THRESHOLDS: CompositionThresholds = {
  signalBands: 3,
  phoneSignal: 0.25,
  phoneStrong: 0.33,
  clusterPt: 2,
  maxLeftEdges: 2,
  nearMissMinPt: 2,
  nearMissMaxPt: 16,
  maxColumnShare: 0.6,
  narrowestWidth: 320,
  sparseItems: 3,
  emptyShare: 0.4,
};

/**
 * What the block-map algorithm itself uses (not a check's threshold): how far apart ink must be to split bands and blocks, and how a divider
 * looks. Changing one changes every block map, so the algorithm's version hashes them (`blockMapVersion`).
 */
export const BLOCK_MAP_PARAMS = {
  /** A vertical run of background this tall (points) separates two bands. */
  bandGapPt: 8,
  /** A horizontal run of background this wide separates two blocks of a band. */
  blockGapPt: 12,
  /** ...or this share of the band's line height, when that is wider (a large title's word gap is wider than a row's). */
  blockGapLineShare: 0.6,
  /** A pixel is ink when its colour differs from the background by more than this in any channel (0 to 255). */
  inkTolerance: 12,
  /** A pixel less opaque than this is not ink: the rounded corners of a device screenshot are transparent. */
  minAlpha: 200,
  /** A row with fewer ink pixels than this is blank (noise). */
  minRowInk: 2,
  /** A divider: a solid horizontal line at most this tall (points), spanning at least this share of the width, filled at least this much. */
  dividerMaxHeightPt: 2,
  dividerMinWidthShare: 0.6,
  dividerMinFill: 0.85,
  /** Text lines of a band are split where the ink rows are blank for this long (points). */
  lineGapPt: 1.5,
  /** A repeating group's rows: heights within this ratio (or `rowHeightSlackPt`), the same number of blocks, first left edges within `rowLeftSlackPt`, last right edges within `rowRightSlackPt`. */
  rowHeightRatio: 1.3,
  rowHeightSlackPt: 3,
  rowLeftSlackPt: 3,
  rowRightSlackPt: 6,
  /** Blocks whose centres are this close to the middle with equal margins are centred content, left out of the edge clusters. */
  centredSlackPt: 4,
  centredMinMarginPt: 28,
  /** A right edge within this many points of the screen's right edge belongs to the trailing zone (`hk:edge-alignment`, `hk:trailing-meta-gap`). */
  trailingZonePt: 48,
  /** A block wider than this share of the width is full-bleed and takes no part in the edge clusters. */
  fullBleedShare: 0.95,
  /** `hk:trailing-meta-gap`: the least gap a title keeps from its trailing meta, in points. */
  minMetaGapPt: 8,
  /** The system areas the platform has when the metadata does not say (points). */
  defaults: {
    ios: { notchedStatusBar: 54, plainStatusBar: 20, notchedHomeIndicator: 34, notchedMinHeight: 812 },
    android: { statusBar: 24, homeIndicator: 0 },
  },
} as const;

/** Bumped by hand when the algorithm's logic changes; the version also hashes `BLOCK_MAP_PARAMS`. */
export const BLOCK_MAP_REVISION = 1;

/** `hoike-blocks@<hash8>`: the algorithm and its parameters ("so a change to it is visible"). */
export function blockMapVersion(): string {
  const h = createHash('sha256').update(`blocks/${String(BLOCK_MAP_REVISION)}\n${JSON.stringify(BLOCK_MAP_PARAMS)}`).digest('hex');
  return `hoike-blocks@${h.slice(0, 8)}`;
}
