import { describe, expect, it } from 'vitest';
import type { DeviceClass } from '../contracts/common.js';
import type { Observation } from '../contracts/observation.js';
import { builtInCatalog, catalogFromRubric } from '../measure/catalog.js';
import { makeFingerprinter } from '../measure/fingerprint.js';
import { canonicalLabel, resolveThresholds, runCompositionChecks, type CompositionInput, type ControlRef } from './composition-checks.js';
import { cluster1d, contentColumn, findRowGroup } from './layout-analysis.js';
import type { BlockKind, Layout, LayoutBand, LayoutBlock } from './layout.js';

// The composition checks, on hand-built layouts (the pixel and DOM builders have their own tests).

const W = 390;
const H = 844;
const fp = makeFingerprinter({ productId: 'd', screenKey: 's', deviceClass: 'phone' });

const blk = (band: number, x: number, y: number, w: number, h: number, kind: BlockKind = 'text', extra: Partial<LayoutBlock> = {}): LayoutBlock => ({ band, box: { x, y, w, h }, edges: { left: x, right: x + w }, kind, ...extra });
function bnd(index: number, blocks: LayoutBlock[], extra: Partial<LayoutBand> = {}): LayoutBand {
  const x0 = Math.min(...blocks.map((b) => b.box.x));
  const x1 = Math.max(...blocks.map((b) => b.box.x + b.box.w));
  const y0 = Math.min(...blocks.map((b) => b.box.y));
  const y1 = Math.max(...blocks.map((b) => b.box.y + b.box.h));
  return { index, box: { x: x0, y: y0, w: x1 - x0, h: y1 - y0 }, blocks, lines: 1, ...(index > 0 ? { separator: 'background' as const } : {}), ...extra };
}
const layout = (bands: LayoutBand[], over: Partial<Layout> = {}): Layout => ({ width: W, height: H, scale: 3, background: '#ffffff', systemAreas: {}, statusBarHeight: 54, homeIndicatorHeight: 34, bands, dividers: [], ...over });
const run = (l: Layout, over: Partial<CompositionInput> = {}): ReturnType<typeof runCompositionChecks> => runCompositionChecks({ layout: l, basis: 'image', platform: 'ios', deviceClass: 'phone', fingerprint: fp, ...over });
const one = (res: ReturnType<typeof runCompositionChecks>, check: string, key?: string): Observation => {
  const hits = res.observations.filter((o) => o.check === check && (key === undefined || (o.value as { key?: string }).key === key));
  expect(hits.length, `${check} ${key ?? ''}`).toBe(1);
  return hits[0]!;
};
const none = (res: ReturnType<typeof runCompositionChecks>, check: string): void => {
  expect(res.observations.filter((o) => o.check === check)).toEqual([]);
};

/** A list of `n` one-line rows (title and date) from y, 48 pt apart. */
const rows = (first: number, n: number, y: number, extra: (i: number) => Partial<LayoutBand> = () => ({})): LayoutBand[] =>
  Array.from({ length: n }, (_, i) => bnd(first + i, [blk(first + i, 16, y + i * 48, 250, 14), blk(first + i, 322, y + i * 48, 50, 12)], extra(i)));

/** The iOS "Conversations" screen's bands, as the block map reads them. */
const icky = (): LayoutBand[] => [
  bnd(0, [blk(0, 34.7, 73, 6.7, 12, 'icon'), blk(0, 74.3, 67.3, 13, 23.7, 'icon')]),
  bnd(1, [blk(1, 343.7, 132.7, 17.7, 17.7, 'icon')], { separator: 'divider' }),
  bnd(2, [blk(2, 17, 199.3, 223.7, 26.7)]),
  bnd(3, [blk(3, 16, 256, 137.3, 44, 'outlined')]),
  ...rows(4, 2, 329.7),
];

describe('layout analysis', () => {
  it('clusters edges within a tolerance and reports the median', () => {
    expect(cluster1d([16, 16.3, 17, 34.7, 74.3], 2)).toEqual([
      { center: 16.3, min: 16, max: 17, count: 3 },
      { center: 34.7, min: 34.7, max: 34.7, count: 1 },
      { center: 74.3, min: 74.3, max: 74.3, count: 1 },
    ]);
    expect(cluster1d([], 2)).toEqual([]);
    expect(cluster1d([10, 12, 14, 16], 2)).toHaveLength(1); // single linkage: each within 2 of the last
  });

  it('finds the first run of alike bands as the list, and says so when there is none', () => {
    const g = findRowGroup(layout(icky()));
    expect(g).toMatchObject({ start: 4, end: 5 });
    const form = layout([bnd(0, [blk(0, 16, 100, 200, 28)]), bnd(1, [blk(1, 16, 160, 340, 60, 'text')]), bnd(2, [blk(2, 16, 260, 120, 44, 'outlined')])]);
    expect(findRowGroup(form)).toBeUndefined();
  });

  it('takes the content column from the edge most blocks share', () => {
    const col = contentColumn(layout(icky()), 2)!;
    expect(col.left).toBeCloseTo(16, 0);
    expect(col.right).toBeCloseTo(372, 0);
  });
});

describe('hk:header-bands', () => {
  it('counts the bands above the first row and signals at three', () => {
    const o = one(run(layout(icky())), 'hk:header-bands');
    expect(o).toMatchObject({ outcome: 'signal', basis: 'image', value: { bands: 4, firstContentBand: 4, dividers: 0 } });
    expect(o.threshold).toEqual({ signalBands: 3 });
    expect(o.implements).toContain('hig:navigation-bars');
    expect(o.fingerprint).toMatch(/^[0-9a-f]{64}$/);
    expect(o.box).toMatchObject({ x: 0, y: 67.3 });
  });

  it('passes with one or two bands', () => {
    const l = layout([bnd(0, [blk(0, 16, 80, 200, 24)]), bnd(1, [blk(1, 16, 130, 200, 36)]), ...rows(2, 3, 200)]);
    expect(one(run(l), 'hk:header-bands')).toMatchObject({ outcome: 'pass-summary', value: { bands: 2 } });
  });

  it('passes with none, and is incomplete when there are no rows to anchor on', () => {
    expect(one(run(layout(rows(0, 3, 80))), 'hk:header-bands')).toMatchObject({ outcome: 'pass-summary', value: { bands: 0 } });
    const detail = layout([bnd(0, [blk(0, 16, 80, 200, 24)]), bnd(1, [blk(1, 16, 140, 330, 90)])]);
    expect(one(run(detail), 'hk:header-bands')).toMatchObject({ outcome: 'incomplete' });
  });

  it('uses the signalBands threshold from the rubric or the caller', () => {
    const l = layout(icky());
    const strict = catalogFromRubric([{ id: 'hk:header-bands', engine: 'hoike', version: 'x', measurability: 'A', title: 't', lens: 'composition', basis: ['image'], applies: {}, implements: ['nn10:H8'], categories: ['UX.LAYOUT.CHROME'], autoPropose: false, thresholds: { signalBands: 5 }, status: 'active' }]);
    expect(one(run(l, { catalog: strict }), 'hk:header-bands').outcome).toBe('pass-summary');
    expect(one(run(l, { catalog: strict }), 'hk:header-bands').implements).toEqual(['nn10:H8']);
    expect(one(run(l, { catalog: strict, thresholds: { signalBands: 4 } }), 'hk:header-bands').outcome).toBe('signal');
  });
});

describe('hk:chrome-share', () => {
  it('measures the share below the status bar and flags more than a third as strong', () => {
    const o = one(run(layout(icky())), 'hk:chrome-share');
    expect(o.outcome).toBe('signal');
    expect(o.value).toMatchObject({ share: 0.349, shareOfScreen: 0.391, strong: true, firstContentY: 329.7 });
  });

  it('is a plain signal between a quarter and a third, and a pass under a quarter', () => {
    // First row at y = 54 + 0.30 * 790 = 291; at y = 54 + 0.2 * 790 = 212.
    const mid = layout([bnd(0, [blk(0, 16, 100, 200, 24)]), ...rows(1, 2, 291)]);
    expect(one(run(mid), 'hk:chrome-share')).toMatchObject({ outcome: 'signal', value: { strong: false } });
    const low = layout([bnd(0, [blk(0, 16, 100, 200, 24)]), ...rows(1, 2, 212)]);
    expect(one(run(low), 'hk:chrome-share').outcome).toBe('pass-summary');
  });

  it('is skipped on anything but a phone, with the reason', () => {
    const res = run(layout(icky()), { deviceClass: 'laptop' as DeviceClass });
    none(res, 'hk:chrome-share');
    expect(res.skipped).toContainEqual({ check: 'hk:chrome-share', reason: 'the chrome-share rule is set for phones; this is a laptop' });
  });
});

describe('hk:edge-alignment', () => {
  it('signals three left edges and a right near miss', () => {
    const o = one(run(layout(icky())), 'hk:edge-alignment');
    expect(o.outcome).toBe('signal');
    expect(o.value).toMatchObject({ leftClusters: 3, rightClusters: 2 });
    const v = o.value as { leftEdges: number[]; rightEdges: number[]; nearMisses: Array<{ side: string; gapPt: number }> };
    expect(v.leftEdges).toEqual([16, 34.7, 74.3]);
    expect(v.nearMisses).toEqual([{ side: 'right', a: 361.4, b: 372, gapPt: 10.6 }]);
  });

  it('passes when everything shares a margin', () => {
    const o = one(run(layout([bnd(0, [blk(0, 16, 100, 200, 24)]), ...rows(1, 4, 160)])), 'hk:edge-alignment');
    expect(o).toMatchObject({ outcome: 'pass-summary', value: { leftClusters: 1, rightClusters: 1, nearMisses: [] } });
  });

  it('leaves centred and full-bleed content out', () => {
    const l = layout([
      bnd(0, [blk(0, 0, 80, 390, 120, 'media')]), // full bleed
      bnd(1, [blk(1, 95, 230, 200, 24)]), // centred (95 left, 95 right)
      ...rows(2, 3, 300),
    ]);
    expect(one(run(l), 'hk:edge-alignment').value).toMatchObject({ leftClusters: 1 });
  });

  it('calls two left edges a few points apart a near miss', () => {
    const l = layout([bnd(0, [blk(0, 16, 100, 200, 24)]), bnd(1, [blk(1, 24, 160, 200, 24)]), bnd(2, [blk(2, 16, 220, 200, 24)])]);
    const o = one(run(l), 'hk:edge-alignment');
    expect(o.outcome).toBe('signal');
    expect((o.value as { nearMisses: unknown[] }).nearMisses).toHaveLength(1);
  });

  it('says nothing when there are no blocks', () => {
    const res = run(layout([]));
    expect(res.observations).toEqual([]);
    expect(res.skipped.map((s) => s.check)).toContain('hk:header-bands');
  });
});

describe('hk:lonely-control', () => {
  it('finds a content-sized button alone between a title and a list', () => {
    const o = one(run(layout(icky())), 'hk:lonely-control');
    expect(o).toMatchObject({ outcome: 'signal', value: { key: 'band:3', blocksInBand: 1, kind: 'outlined' } });
    expect((o.value as { widthShare: number }).widthShare).toBeCloseTo(0.385, 2);
    expect(o.fingerprint).toBe(fp('UX.LAYOUT.GROUPING', 'band:3'));
    expect(o.summary).toMatch(/^An outlined control sits alone/);
  });

  it('ignores an icon, a text link, a wide button, a centred button, and the first and last band', () => {
    const base = (control: LayoutBlock): Layout => layout([bnd(0, [blk(0, 16, 90, 200, 24)]), bnd(1, [control]), ...rows(2, 3, 200)]);
    none(run(base(blk(1, 16, 140, 30, 30, 'icon'))), 'hk:lonely-control');
    none(run(base(blk(1, 16, 140, 100, 16, 'text'))), 'hk:lonely-control');
    none(run(base(blk(1, 16, 140, 340, 44, 'outlined'))), 'hk:lonely-control'); // 95% of the column
    none(run(base(blk(1, 120, 140, 150, 44, 'outlined'))), 'hk:lonely-control'); // centred
    const first = layout([bnd(0, [blk(0, 16, 90, 137, 44, 'outlined')]), ...rows(1, 3, 200)]);
    none(run(first), 'hk:lonely-control');
    const last = layout([...rows(0, 3, 90), bnd(3, [blk(3, 16, 300, 137, 44, 'outlined')])]);
    none(run(last), 'hk:lonely-control');
  });

  it('takes a DOM control with a container as button-like, and a filled one as well', () => {
    const l = layout([bnd(0, [blk(0, 16, 90, 200, 24)]), bnd(1, [blk(1, 16, 140, 130, 44, 'filled', { control: true, role: 'button', name: 'New conversation' })]), ...rows(2, 3, 220)]);
    const o = one(run(l, { basis: 'dom' }), 'hk:lonely-control');
    expect(o).toMatchObject({ basis: 'dom', identity: 'button "New conversation"' });
  });
});

describe('hk:trailing-meta-gap', () => {
  it('measures the title, the date and the gap, and says whether the title truncates at 320', () => {
    const res = run(layout(icky()));
    const row2 = one(res, 'hk:trailing-meta-gap', 'row:2');
    expect(row2.outcome).toBe('signal');
    expect(row2.value).toMatchObject({ titleW: 250, metaW: 50, gapPt: 56, needsPt: 308, narrowestWidth: 320, truncatesAtNarrowest: true });
    expect((row2.value as { availablePt: number }).availablePt).toBeCloseTo(288, 0);
  });

  it('passes a row that fits', () => {
    const l = layout([bnd(0, [blk(0, 16, 100, 200, 24)]), ...rows(1, 3, 160).map((r) => ({ ...r, blocks: [blk(r.index, 16, r.box.y, 120, 14), blk(r.index, 330, r.box.y, 44, 12)] }))]);
    const res = run(l);
    expect(res.observations.filter((o) => o.check === 'hk:trailing-meta-gap').every((o) => o.outcome === 'pass-summary')).toBe(true);
  });

  it('flags a row that runs the whole column when the others keep their date apart', () => {
    const l = layout([
      bnd(0, [blk(0, 16, 100, 200, 24)]),
      bnd(1, [blk(1, 16, 160, 120, 14), blk(1, 330, 160, 44, 12)]),
      bnd(2, [blk(2, 16, 208, 357, 14)]), // title and date merged: no 12 pt gap to split them
      bnd(3, [blk(3, 16, 256, 120, 14), blk(3, 330, 256, 44, 12)]),
    ]);
    const o = one(run(l), 'hk:trailing-meta-gap', 'row:2');
    expect(o).toMatchObject({ outcome: 'signal', value: { merged: true } });
  });

  it('is skipped when no row has a trailing meta, or there are no rows', () => {
    const plain = layout([bnd(0, [blk(0, 16, 100, 200, 24)]), ...Array.from({ length: 3 }, (_, i) => bnd(1 + i, [blk(1 + i, 16, 160 + i * 48, 250, 14)]))]);
    expect(run(plain).skipped).toContainEqual({ check: 'hk:trailing-meta-gap', reason: 'no list row has a title with a trailing date or count' });
    const noRows = layout([bnd(0, [blk(0, 16, 100, 200, 24)])]);
    expect(run(noRows).skipped).toContainEqual({ check: 'hk:trailing-meta-gap', reason: 'no list rows were found' });
  });
});

describe('hk:row-structure', () => {
  it('signals thin one-line rows with no separators', () => {
    expect(one(run(layout(icky())), 'hk:row-structure')).toMatchObject({ outcome: 'signal', value: { rows: 2, linesPerRow: [1, 1], pitchPt: 48, separators: 0, hasSeparators: false } });
  });

  it('passes rows with a preview line, or with separators', () => {
    const two = layout([bnd(0, [blk(0, 16, 100, 200, 24)]), ...rows(1, 3, 160, () => ({ lines: 2 }))]);
    expect(one(run(two), 'hk:row-structure')).toMatchObject({ outcome: 'pass-summary', value: { linesPerRow: [2, 2, 2] } });
    const sep = layout([bnd(0, [blk(0, 16, 100, 200, 24)]), ...rows(1, 3, 160, (i) => (i > 0 ? { separator: 'divider' as const } : {}))]);
    expect(one(run(sep), 'hk:row-structure')).toMatchObject({ outcome: 'pass-summary', value: { separators: 2, hasSeparators: true } });
  });

  it('is skipped without rows', () => {
    expect(run(layout([bnd(0, [blk(0, 16, 100, 200, 24)])])).skipped).toContainEqual({ check: 'hk:row-structure', reason: 'no list rows were found' });
  });
});

describe('hk:dead-space', () => {
  it('signals a sparse list over a mostly empty screen with nothing below it', () => {
    const o = one(run(layout(icky())), 'hk:dead-space');
    expect(o).toMatchObject({ outcome: 'signal', value: { items: 2, list: true, actionBelow: false } });
    expect((o.value as { share: number }).share).toBeCloseTo(0.536, 2);
  });

  it('passes when an action sits below the list, or the list is long, or the screen is full', () => {
    const withAction = layout([...icky(), bnd(6, [blk(6, 16, 440, 340, 44, 'filled')])]);
    expect(one(run(withAction), 'hk:dead-space').outcome).toBe('pass-summary');
    const long = layout([bnd(0, [blk(0, 16, 100, 200, 24)]), ...rows(1, 12, 160)]);
    expect(one(run(long), 'hk:dead-space')).toMatchObject({ outcome: 'pass-summary', value: { items: 12 } });
    const emptyish = layout([bnd(0, [blk(0, 16, 100, 200, 24)]), bnd(1, [blk(1, 16, 160, 340, 90)])]);
    expect(one(run(emptyish), 'hk:dead-space')).toMatchObject({ outcome: 'pass-summary', value: { list: false } });
  });
});

describe('hk:duplicate-actions', () => {
  const compose: ControlRef = { label: 'New conversation', role: 'button', destination: 'conversations/new', box: { x: 335, y: 128, w: 40, h: 30 } };
  const cta: ControlRef = { label: '+ New conversation', role: 'button', destination: 'conversations/new', box: { x: 16, y: 257, w: 138, h: 44 } };
  const back: ControlRef = { label: 'Back', role: 'button', box: { x: 20, y: 70, w: 30, h: 30 } };

  it('is skipped without controls, with the reason', () => {
    const res = run(layout(icky()));
    none(res, 'hk:duplicate-actions');
    expect(res.skipped.find((s) => s.check === 'hk:duplicate-actions')!.reason).toMatch(/needs a DOM or an elements dump/);
    expect(run(layout(icky()), { noControlsReason: 'custom' }).skipped.find((s) => s.check === 'hk:duplicate-actions')!.reason).toBe('custom');
  });

  it('matches the compose icon and the button by destination, and by label', () => {
    const res = run(layout(icky()), { controls: [back, compose, cta] });
    const o = one(res, 'hk:duplicate-actions');
    expect(o).toMatchObject({ outcome: 'signal', value: { count: 2, destination: 'conversations/new', key: 'dest:conversations/new' } });
    expect(o.box).toMatchObject({ x: 16, y: 128 });
    const { destination: _gone, ...ctaNoDest } = cta;
    const byLabel = run(layout(icky()), { controls: [{ ...compose, destination: '' }, ctaNoDest] });
    expect(one(byLabel, 'hk:duplicate-actions').value).toMatchObject({ key: 'label:new conversation', count: 2 });
    expect(res.skipped.find((s) => s.check === 'hk:duplicate-actions')).toBeUndefined();
  });

  it('does not match different controls, one control drawn twice, or controls on different screens', () => {
    none(run(layout(icky()), { controls: [back, compose] }), 'hk:duplicate-actions');
    none(run(layout(icky()), { controls: [cta, { ...cta, box: { x: 18, y: 259, w: 130, h: 40 } }] }), 'hk:duplicate-actions'); // the same place
    none(run(layout(icky()), { controls: [cta, { ...cta, box: { x: 16, y: 1800, w: 138, h: 44 } }] }), 'hk:duplicate-actions'); // a screen further down
  });

  it('merges three controls into one group and caps the list', () => {
    const three = run(layout(icky()), { controls: [compose, cta, { label: 'Start a chat', destination: 'conversations/new', box: { x: 16, y: 600, w: 200, h: 44 } }] });
    expect(one(three, 'hk:duplicate-actions').value).toMatchObject({ count: 3 });
    const many: ControlRef[] = Array.from({ length: 30 }, (_, i) => ({ label: `Item ${String(i)}`, destination: `d${String(i % 15)}`, box: { x: 16, y: 10 + i * 20, w: 100, h: 16 } }));
    expect(run(layout(icky()), { controls: many }).observations.filter((o) => o.check === 'hk:duplicate-actions').length).toBe(10);
  });

  it('compares labels without case, punctuation or a leading plus', () => {
    expect(canonicalLabel('+ New conversation')).toBe('new conversation');
    expect(canonicalLabel('NEW   Conversation!')).toBe('new conversation');
    expect(canonicalLabel('')).toBe('');
  });
});

describe('thresholds and the catalog', () => {
  it('layers defaults, the catalog and the caller', () => {
    expect(resolveThresholds(builtInCatalog).signalBands).toBe(3);
    expect(resolveThresholds(builtInCatalog, { signalBands: 5 }).signalBands).toBe(5);
    expect(resolveThresholds(builtInCatalog).narrowestWidth).toBe(320);
  });

  it('gives every observation its check, version, requirements and a 64-hex fingerprint, and never an auto-propose', () => {
    const res = run(layout(icky()), { controls: [] });
    for (const o of res.observations) {
      expect(o.checkVersion).toMatch(/^hoike-blocks@[0-9a-f]{8}$/);
      expect(o.fingerprint).toMatch(/^[0-9a-f]{64}$/);
      expect(o.implements.length).toBeGreaterThan(0);
      expect(o.basis).toBe('image');
      expect((o.summary ?? '').length).toBeLessThanOrEqual(300);
      expect(builtInCatalog.get(o.check)!.autoPropose).toBe(false);
    }
  });

  it('fingerprints the same issue in the same place alike, and a different place differently', () => {
    const a = one(run(layout(icky())), 'hk:lonely-control');
    const b = one(run(layout(icky())), 'hk:lonely-control');
    expect(a.fingerprint).toBe(b.fingerprint);
    const other = runCompositionChecks({ layout: layout(icky()), basis: 'image', platform: 'ios', deviceClass: 'phone', fingerprint: makeFingerprinter({ productId: 'd', screenKey: 'other', deviceClass: 'phone' }) });
    expect(one(other, 'hk:lonely-control').fingerprint).not.toBe(a.fingerprint);
  });
});
