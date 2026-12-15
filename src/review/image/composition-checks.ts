import type { Box, DeviceClass, JsonValue, Platform } from '../contracts/common.js';
import type { Observation, ObservationBasis, ObservationOutcome } from '../contracts/observation.js';
import { builtInCatalog, type CheckCatalog } from '../measure/catalog.js';
import type { ObservationFingerprinter } from '../measure/fingerprint.js';
import { cluster1d, contentColumn, edgeValues, findRowGroup, median, type Cluster, type RowGroup } from './layout-analysis.js';
import { isContainedControl, isControlLike, type Layout, type LayoutBlock } from './layout.js';
import { BLOCK_MAP_PARAMS as P, DEFAULT_THRESHOLDS, blockMapVersion, type CompositionThresholds } from './thresholds.js';

// The composition checks. They are signals, never auto-proposed. They run on a `Layout`, which either basis can build, so the same code gives a
// DOM observation on a captured page and an image observation on any screenshot.

/** A control as a DOM or an elements dump describes it (`hk:duplicate-actions`). */
export interface ControlRef {
  label: string;
  role?: string;
  destination?: string;
  box: Box;
}

export interface CompositionInput {
  layout: Layout;
  basis: ObservationBasis;
  platform: Platform;
  deviceClass: DeviceClass;
  /** An elements dump or the DOM's controls. Absent: `hk:duplicate-actions` is skipped, with the reason. */
  controls?: readonly ControlRef[];
  /** The rubric's checks (thresholds, requirement ids, category leaves). The built-in catalog by default. */
  catalog?: CheckCatalog;
  /** Overrides on top of the catalog's thresholds. */
  thresholds?: Partial<CompositionThresholds>;
  fingerprint: ObservationFingerprinter;
  /** Why `hk:duplicate-actions` cannot run when there are no controls (the kit's coverage uses it). */
  noControlsReason?: string;
}

export interface SkippedCheck {
  check: string;
  reason: string;
}

export interface CompositionResult {
  observations: Observation[];
  skipped: SkippedCheck[];
}

/** The ids of the composition checks, in the order they run. */
export const COMPOSITION_CHECKS = [
  'hk:header-bands',
  'hk:chrome-share',
  'hk:edge-alignment',
  'hk:lonely-control',
  'hk:trailing-meta-gap',
  'hk:row-structure',
  'hk:dead-space',
  'hk:duplicate-actions',
] as const;

const r1 = (v: number): number => Math.round(v * 10) / 10;
const r2 = (v: number): number => Math.round(v * 100) / 100;
const r3 = (v: number): number => Math.round(v * 1000) / 1000;
const pct = (v: number): number => Math.round(v * 100);

/** The thresholds a check runs with: the defaults, then the catalog's, then the caller's. */
export function resolveThresholds(catalog: CheckCatalog, over?: Partial<CompositionThresholds>): CompositionThresholds {
  const merged: Record<string, unknown> = { ...DEFAULT_THRESHOLDS };
  for (const id of COMPOSITION_CHECKS) {
    const t = catalog.get(id)?.thresholds;
    if (t === undefined) continue;
    for (const [k, v] of Object.entries(t)) if (k in DEFAULT_THRESHOLDS && typeof v === 'number') merged[k] = v;
  }
  for (const [k, v] of Object.entries(over ?? {})) if (typeof v === 'number') merged[k] = v;
  return merged as unknown as CompositionThresholds;
}

export function runCompositionChecks(input: CompositionInput): CompositionResult {
  const catalog = input.catalog ?? builtInCatalog;
  const t = resolveThresholds(catalog, input.thresholds);
  const version = blockMapVersion();
  const { layout } = input;
  const observations: Observation[] = [];
  const skipped: SkippedCheck[] = [];

  const make = (
    check: string,
    outcome: ObservationOutcome,
    anchor: string,
    parts: { value: JsonValue; threshold?: JsonValue; box?: Box; summary: string; identity?: string },
  ): void => {
    const meta = catalog.get(check);
    const leaf = meta?.categories[0] ?? 'UX.LAYOUT';
    observations.push({
      check,
      checkVersion: version,
      outcome,
      ...(parts.identity !== undefined ? { identity: parts.identity } : {}),
      ...(parts.box !== undefined ? { box: { x: r2(parts.box.x), y: r2(parts.box.y), w: r2(parts.box.w), h: r2(parts.box.h) } } : {}),
      value: parts.value,
      ...(parts.threshold !== undefined ? { threshold: parts.threshold } : {}),
      implements: [...(meta?.implements ?? [])],
      fingerprint: input.fingerprint(leaf, anchor),
      summary: parts.summary.slice(0, 300),
      basis: input.basis,
    });
  };

  const group = findRowGroup(layout);
  const column = contentColumn(layout, t.clusterPt);

  if (layout.bands.length === 0) {
    for (const c of COMPOSITION_CHECKS) skipped.push({ check: c, reason: 'no content was found below the system status bar' });
    return { observations, skipped };
  }

  headerBands(layout, group, t, make);
  chromeShare(layout, group, t, input.deviceClass, make, skipped);
  edgeAlignment(layout, t, make);
  lonelyControl(layout, column, t, make);
  trailingMetaGap(layout, group, column, t, make, skipped);
  rowStructure(layout, group, make, skipped);
  deadSpace(layout, group, t, make);
  if (input.controls === undefined) skipped.push({ check: 'hk:duplicate-actions', reason: input.noControlsReason ?? 'needs a DOM or an elements dump (accessibility labels and frames)' });
  else duplicateActions(input.controls, layout, make);

  return { observations, skipped };
}

type Make = (check: string, outcome: ObservationOutcome, anchor: string, parts: { value: JsonValue; threshold?: JsonValue; box?: Box; summary: string; identity?: string }) => void;

// ---- hk:header-bands ----

function headerBands(layout: Layout, group: RowGroup | undefined, t: CompositionThresholds, make: Make): void {
  const threshold = { signalBands: t.signalBands };
  if (group === undefined) {
    make('hk:header-bands', 'incomplete', 'header', {
      value: { reason: 'no repeating rows were found, so there is no first content block to count the bands above' },
      threshold,
      summary: 'Header bands could not be counted: the screen has no list of rows to anchor "content" on.',
    });
    return;
  }
  const above = layout.bands.slice(0, group.start);
  const firstContentY = group.rows[0]!.box.y;
  const top = above[0]?.box.y ?? firstContentY;
  const dividersAbove = layout.dividers.filter((d) => d.y < firstContentY).length;
  const n = above.length;
  make('hk:header-bands', n >= t.signalBands ? 'signal' : 'pass-summary', 'header', {
    value: { bands: n, firstContentBand: group.start, firstContentY: r1(firstContentY), dividers: dividersAbove, anchor: 'repeating-rows' },
    threshold,
    box: { x: 0, y: top, w: layout.width, h: firstContentY - top },
    summary: `${String(n)} ${n === 1 ? 'band sits' : 'bands sit'} above the first content row, which starts ${String(pct(firstContentY / layout.height))}% of the way down the screen.`,
  });
}

// ---- hk:chrome-share ----

function chromeShare(layout: Layout, group: RowGroup | undefined, t: CompositionThresholds, deviceClass: DeviceClass, make: Make, skipped: SkippedCheck[]): void {
  if (deviceClass !== 'phone') {
    skipped.push({ check: 'hk:chrome-share', reason: `the chrome-share rule is set for phones; this is a ${deviceClass}` });
    return;
  }
  const threshold = { phoneSignal: t.phoneSignal, phoneStrong: t.phoneStrong };
  if (group === undefined) {
    make('hk:chrome-share', 'incomplete', 'header', {
      value: { reason: 'no repeating rows were found, so there is no first content block to measure down to' },
      threshold,
      summary: 'The share of the screen taken by chrome could not be measured: there is no list of rows to anchor "content" on.',
    });
    return;
  }
  const firstContentY = group.rows[0]!.box.y;
  const below = Math.max(1, layout.height - layout.statusBarHeight);
  const share = Math.max(0, (firstContentY - layout.statusBarHeight) / below);
  const strong = share > t.phoneStrong;
  make('hk:chrome-share', share > t.phoneSignal ? 'signal' : 'pass-summary', 'header', {
    value: { share: r3(share), shareOfScreen: r3(firstContentY / layout.height), firstContentY: r1(firstContentY), statusBarHeight: layout.statusBarHeight, height: r1(layout.height), strong },
    threshold,
    box: { x: 0, y: layout.statusBarHeight, w: layout.width, h: Math.max(0, firstContentY - layout.statusBarHeight) },
    summary: `${String(pct(share))}% of the screen below the status bar is chrome above the first content row${strong ? ' (more than a third)' : ''}.`,
  });
}

// ---- hk:edge-alignment ----

interface NearMiss {
  side: 'left' | 'right';
  a: number;
  b: number;
  gapPt: number;
}

function nearMisses(side: 'left' | 'right', clusters: readonly Cluster[], t: CompositionThresholds): NearMiss[] {
  const out: NearMiss[] = [];
  for (let i = 0; i + 1 < clusters.length; i++) {
    const gap = clusters[i + 1]!.center - clusters[i]!.center;
    if (gap >= t.nearMissMinPt && gap <= t.nearMissMaxPt) out.push({ side, a: clusters[i]!.center, b: clusters[i + 1]!.center, gapPt: r1(gap) });
  }
  return out;
}

function edgeAlignment(layout: Layout, t: CompositionThresholds, make: Make): void {
  const e = edgeValues(layout);
  if (e.left.length === 0 && e.right.length === 0) return;
  const left = cluster1d(e.left, t.clusterPt);
  const right = cluster1d(e.right, t.clusterPt);
  const near = [...nearMisses('left', left, t), ...nearMisses('right', right, t)];
  const tooMany = left.length > t.maxLeftEdges;
  const outcome: ObservationOutcome = tooMany || near.length > 0 ? 'signal' : 'pass-summary';
  const parts: string[] = [];
  if (tooMany) parts.push(`content starts at ${String(left.length)} different left edges`);
  for (const n of near) parts.push(`${n.side} edges ${String(r1(n.a))} and ${String(r1(n.b))} sit ${String(n.gapPt)} apart`);
  make('hk:edge-alignment', outcome, 'column', {
    value: {
      leftEdges: left.map((c) => r1(c.center)),
      rightEdges: right.map((c) => r1(c.center)),
      leftClusters: left.length,
      rightClusters: right.length,
      nearMisses: near.map((n) => ({ side: n.side, a: r1(n.a), b: r1(n.b), gapPt: n.gapPt })),
    },
    threshold: { clusterPt: t.clusterPt, maxLeftEdges: t.maxLeftEdges, nearMissMinPt: t.nearMissMinPt, nearMissMaxPt: t.nearMissMaxPt },
    summary: parts.length > 0 ? `Alignment: ${parts.join('; ')}.` : `Content shares ${String(left.length)} left and ${String(right.length)} right edge${right.length === 1 ? '' : 's'}.`,
  });
}

// ---- hk:lonely-control ----

function lonelyControl(layout: Layout, column: { left: number; right: number } | undefined, t: CompositionThresholds, make: Make): void {
  if (column === undefined) return;
  const colW = Math.max(1, column.right - column.left);
  for (let i = 1; i + 1 < layout.bands.length; i++) {
    const band = layout.bands[i]!;
    if (band.blocks.length !== 1) continue;
    const block = band.blocks[0]!;
    if (!isContainedControl(block) && !(block.control === true && block.kind !== 'icon' && block.kind !== 'text')) continue;
    const share = block.box.w / colW;
    if (share >= t.maxColumnShare) continue;
    // A button centred in its column is a composed call to action; one that starts at the column's edge is wedged into the flow.
    if (Math.abs(block.edges.left - column.left) > 6) continue;
    const above = layout.bands[i - 1]!;
    const below = layout.bands[i + 1]!;
    make('hk:lonely-control', 'signal', `band:${String(i)}`, {
      value: { key: `band:${String(i)}`, band: i, blocksInBand: 1, widthShare: r3(share), columnWidth: r1(colW), kind: block.kind, above: describeBand(above), below: describeBand(below) },
      threshold: { maxColumnShare: t.maxColumnShare },
      box: block.box,
      ...(block.role !== undefined && block.name !== undefined ? { identity: `${block.role} "${block.name}"` } : {}),
      summary: `${block.kind === 'outlined' ? 'An outlined control' : block.kind === 'filled' ? 'A filled control' : 'A control'} sits alone in its band, ${String(pct(share))}% of the content column wide, between ${describeBand(above)} and ${describeBand(below)}.`,
    });
  }
}

function describeBand(b: { blocks: LayoutBlock[]; lines: number; box: Box }): string {
  const k = b.blocks[0]?.kind;
  if (b.blocks.length === 1 && k !== undefined && k !== 'text') return `a ${k} block`;
  return b.blocks.length === 1 ? 'a line of content' : `a row of ${String(b.blocks.length)} blocks`;
}

// ---- hk:trailing-meta-gap ----

function trailingMetaGap(layout: Layout, group: RowGroup | undefined, column: { left: number; right: number } | undefined, t: CompositionThresholds, make: Make, skipped: SkippedCheck[]): void {
  const reason = 'no list row has a title with a trailing date or count';
  if (group === undefined) {
    skipped.push({ check: 'hk:trailing-meta-gap', reason: 'no list rows were found' });
    return;
  }
  const pairs = group.rows.map((row) => {
    const left = row.blocks[0];
    const right = row.blocks.length === 2 ? row.blocks[1] : undefined;
    const ok = left !== undefined && right !== undefined && left.kind === 'text' && right.box.x >= layout.width / 2 && right.edges.right >= layout.width - P.trailingZonePt;
    return ok ? { left, right } : undefined;
  });
  if (!pairs.some((p) => p !== undefined)) {
    // One wide block that runs nearly to the margin, in a list where nothing else does, can be a title and a date set too close to split (the block gap is 12 pt).
    skipped.push({ check: 'hk:trailing-meta-gap', reason });
    return;
  }
  const margin = column?.left ?? group.rows[0]!.blocks[0]!.edges.left;
  const available = t.narrowestWidth - 2 * margin;
  group.rows.forEach((row, i) => {
    const key = `row:${String(i + 1)}`;
    const pair = pairs[i];
    if (pair !== undefined) {
      // The title is the line the date sits on: a row's preview line can be longer and is allowed to truncate.
      const metaMid = pair.right.box.y + pair.right.box.h / 2;
      const lines = pair.left.lineBoxes ?? [pair.left.box];
      const line = lines.find((l) => metaMid >= l.y && metaMid <= l.y + l.h) ?? lines[0]!;
      const titleW = line.w;
      const metaW = pair.right.box.w;
      const gap = pair.right.edges.left - (line.x + line.w);
      const needs = titleW + metaW + P.minMetaGapPt;
      const truncates = needs > available;
      make('hk:trailing-meta-gap', truncates ? 'signal' : 'pass-summary', key, {
        value: { key, index: i + 1, titleW: r1(titleW), metaW: r1(metaW), gapPt: r1(gap), needsPt: r1(needs), availablePt: r1(available), narrowestWidth: t.narrowestWidth, truncatesAtNarrowest: truncates },
        threshold: { narrowestWidth: t.narrowestWidth, minGapPt: P.minMetaGapPt },
        box: row.box,
        summary: `Row ${String(i + 1)}: title ${String(r1(titleW))}, date or count ${String(r1(metaW))}, gap ${String(r1(gap))}${truncates ? `; at ${String(t.narrowestWidth)} the row needs ${String(r1(needs))} of ${String(r1(available))}, so the title truncates` : ''}.`,
      });
      return;
    }
    // A row of one block that spans nearly the whole column, next to rows that have a separate trailing meta: the title and its meta may be set too close to tell apart.
    const only = row.blocks.length === 1 ? row.blocks[0] : undefined;
    if (only !== undefined && column !== undefined && only.box.w >= 0.85 * (column.right - column.left) && only.edges.right >= column.right - 4) {
      make('hk:trailing-meta-gap', 'signal', key, {
        value: { key, index: i + 1, merged: true, widthShare: r3(only.box.w / (column.right - column.left)), blockGapPt: P.blockGapPt },
        box: row.box,
        summary: `Row ${String(i + 1)} runs the full width of the column where other rows keep their date or count apart: a title and its trailing text may be less than ${String(P.blockGapPt)} apart.`,
      });
    }
  });
}

// ---- hk:row-structure ----

function rowStructure(layout: Layout, group: RowGroup | undefined, make: Make, skipped: SkippedCheck[]): void {
  if (group === undefined) {
    skipped.push({ check: 'hk:row-structure', reason: 'no list rows were found' });
    return;
  }
  const rows = group.rows;
  const pitches = rows.slice(1).map((r, i) => r.box.y - rows[i]!.box.y);
  const separators = rows.slice(1).filter((r) => r.separator === 'divider').length;
  const lines = rows.map((r) => r.lines);
  const thin = lines.every((l) => l === 1) && separators === 0;
  make('hk:row-structure', thin ? 'signal' : 'pass-summary', 'rows', {
    value: {
      rows: rows.length,
      linesPerRow: lines,
      rowHeights: rows.map((r) => r1(r.box.h)),
      pitchPt: r1(median(pitches)),
      separators,
      hasSeparators: separators > 0,
    },
    box: { x: 0, y: rows[0]!.box.y, w: layout.width, h: rows[rows.length - 1]!.box.y + rows[rows.length - 1]!.box.h - rows[0]!.box.y },
    summary: `${String(rows.length)} list rows, ${lines.every((l) => l === 1) ? 'one line each' : `${lines.join(', ')} lines`}, ${pitches.length > 0 ? `${String(r1(median(pitches)))} apart, ` : ''}${separators > 0 ? 'with separators' : 'no separators'}.`,
  });
}

// ---- hk:dead-space ----

function deadSpace(layout: Layout, group: RowGroup | undefined, t: CompositionThresholds, make: Make): void {
  const lastBottom = Math.max(...layout.bands.map((b) => b.box.y + b.box.h));
  const share = Math.min(1, Math.max(0, (layout.height - lastBottom) / layout.height));
  const items = group?.rows.length ?? 0;
  const afterList = group !== undefined ? layout.bands.slice(group.end + 1) : [];
  const actionBelow = afterList.some((b) => b.blocks.some(isControlLike));
  const sparse = group !== undefined && items <= t.sparseItems && share > t.emptyShare && !actionBelow;
  make('hk:dead-space', sparse ? 'signal' : 'pass-summary', 'below-content', {
    value: { share: r3(share), lastContentBottom: r1(lastBottom), height: r1(layout.height), items, list: group !== undefined, actionBelow },
    threshold: { sparseItems: t.sparseItems, emptyShare: t.emptyShare },
    box: { x: 0, y: lastBottom, w: layout.width, h: Math.max(0, layout.height - lastBottom) },
    summary: sparse
      ? `${String(pct(share))}% of the screen below the last row is empty, under a list of ${String(items)} ${items === 1 ? 'item' : 'items'}, with no action or suggestion below it.`
      : `${String(pct(share))}% of the screen is empty below the last content.`,
  });
}

// ---- hk:duplicate-actions ----

/** A label in the form two controls are compared by: case, punctuation, a leading "+" and spacing do not tell them apart. */
export function canonicalLabel(label: string): string {
  return label
    .normalize('NFKD')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

const overlap = (a: Box, b: Box): number => {
  const w = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x);
  const h = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y);
  if (w <= 0 || h <= 0) return 0;
  return (w * h) / Math.max(1, Math.min(a.w * a.h, b.w * b.h));
};

function duplicateActions(controls: readonly ControlRef[], layout: Layout, make: Make): void {
  // Only controls on one screen at once can duplicate each other: a header link and a footer link are two places, not one wasted choice.
  const onScreen = controls.filter((c) => c.box.w > 0 && c.box.h > 0 && c.box.y < layout.height);
  const parent = onScreen.map((_, i) => i);
  const find = (i: number): number => {
    let r = i;
    while (parent[r] !== r) r = parent[r]!;
    return r;
  };
  const union = (a: number, b: number): void => {
    parent[find(a)] = find(b);
  };
  for (let i = 0; i < onScreen.length; i++) {
    for (let j = i + 1; j < onScreen.length; j++) {
      const a = onScreen[i]!;
      const b = onScreen[j]!;
      if (overlap(a.box, b.box) > 0.5) continue; // one control drawn twice (a link around an image and its title), not two
      const da = a.destination?.trim();
      const db = b.destination?.trim();
      const same = (da !== undefined && da !== '' && da === db) || (canonicalLabel(a.label) !== '' && canonicalLabel(a.label) === canonicalLabel(b.label));
      if (same) union(i, j);
    }
  }
  const groups = new Map<number, ControlRef[]>();
  onScreen.forEach((c, i) => groups.set(find(i), [...(groups.get(find(i)) ?? []), c]));
  let emitted = 0;
  for (const members of groups.values()) {
    if (members.length < 2 || emitted >= 10) continue;
    emitted++;
    const label = members.find((m) => canonicalLabel(m.label) !== '')?.label ?? members[0]!.label;
    const destination = members.find((m) => m.destination !== undefined && m.destination !== '')?.destination;
    const key = destination !== undefined && destination !== '' ? `dest:${destination}` : `label:${canonicalLabel(label)}`;
    const x0 = Math.min(...members.map((m) => m.box.x));
    const y0 = Math.min(...members.map((m) => m.box.y));
    const x1 = Math.max(...members.map((m) => m.box.x + m.box.w));
    const y1 = Math.max(...members.map((m) => m.box.y + m.box.h));
    make('hk:duplicate-actions', 'signal', key, {
      value: {
        key,
        count: members.length,
        ...(destination !== undefined && destination !== '' ? { destination } : {}),
        members: members.map((m) => ({ label: m.label, ...(m.role !== undefined ? { role: m.role } : {}), box: { x: r1(m.box.x), y: r1(m.box.y), w: r1(m.box.w), h: r1(m.box.h) } })),
      },
      box: { x: x0, y: y0, w: x1 - x0, h: y1 - y0 },
      summary: `${String(members.length)} controls do the same thing${destination !== undefined && destination !== '' ? ` (they lead to ${destination})` : ` (all are called "${label}")`}: ${members.map((m) => `"${m.label}"`).join(' and ')}.`,
    });
  }
}
