import { describe, it, expect } from 'vitest';
import type { A11ySnapshot, Box, LayoutFact, SnapshotElement } from '../core/driver.js';
import type { LayoutCondition, SizeCondition } from '../control/types.js';
import { betweenIn, describeLayout, describeSize, evaluateLayout, evaluateSize, probeTargetsOf, readGeometry, type GeometryRead } from './layout.js';
import { evaluateCondition } from './conditions.js';
import { identify } from '../screens/identity.js';

// Layout checks (LC-1) on fixed boxes and fixed trees: no browser.

const MAIN: Array<{ role: string; name?: string }> = [{ role: 'main' }];
const el = (n: number, role: string, name: string, region = MAIN): SnapshotElement => ({ ref: `@e${String(n)}`, role, name, region });
const snap = (elements: SnapshotElement[]): A11ySnapshot => ({ url: 'http://fixture/studies', sig: 's', elements });
const box = (x: number, y: number, width: number, height: number): Box => ({ x, y, width, height });
const geo = (facts: Record<string, LayoutFact>): GeometryRead => ({ byRef: new Map(Object.entries(facts)) });
const at = (b: Box, lines = 1): LayoutFact => ({ found: true, box: b, lines });

// The Studies screen as the web has it: New study, then search, then the list.
const WEB = snap([el(1, 'heading', 'Studies'), el(2, 'button', 'New study'), el(3, 'searchbox', 'Search studies'), el(4, 'link', 'Chapter 3-4'), el(5, 'link', 'Chapter 8')]);
const WEB_GEO = geo({ '@e2': at(box(20, 100, 120, 40)), '@e3': at(box(20, 150, 300, 40)), '@e4': at(box(20, 200, 300, 60)), '@e5': at(box(20, 270, 300, 60)) });
// The iOS order: search, a "Read" section, then New study and the list.
const IOS = snap([el(1, 'heading', 'Studies'), el(3, 'searchbox', 'Search studies'), el(6, 'heading', 'Read'), el(2, 'button', 'New study'), el(4, 'link', 'Chapter 3-4')]);

const layout = (relation: LayoutCondition['relation'], over: Partial<LayoutCondition> = {}): LayoutCondition => ({
  kind: 'layout', a: { targetName: 'New study' }, b: { targetName: 'Search studies' }, relation, ...over,
});

describe('layout: box relations', () => {
  it('above holds when a ends where b starts', () => {
    const v = evaluateLayout(layout('above'), WEB, WEB_GEO);
    expect(v.holds).toBe(true);
    expect(v.actual).toContain('is above');
  });

  it('below fails with the numbers, in plain words (the gm case)', () => {
    const g = geo({ '@e2': at(box(20, 212, 120, 40)), '@e3': at(box(20, 150, 300, 38)) });
    const v = evaluateLayout(layout('above'), IOS, g);
    expect(v.holds).toBe(false);
    expect(v.actual).toBe('"New study" is below "Search studies" (its top is 212 px, the bottom of "Search studies" is 188 px)');
    expect(v.expected).toBe('"New study" is above "Search studies"');
  });

  it('each relation reads its edges', () => {
    const a = at(box(0, 0, 100, 40));
    const below = at(box(0, 60, 100, 40));
    const right = at(box(150, 0, 100, 40));
    const s = snap([el(2, 'button', 'New study'), el(3, 'searchbox', 'Search studies')]);
    expect(evaluateLayout(layout('above'), s, geo({ '@e2': a, '@e3': below })).holds).toBe(true);
    expect(evaluateLayout(layout('below'), s, geo({ '@e2': below, '@e3': a })).holds).toBe(true);
    expect(evaluateLayout(layout('below'), s, geo({ '@e2': a, '@e3': below })).holds).toBe(false);
    expect(evaluateLayout(layout('leftOf'), s, geo({ '@e2': a, '@e3': right })).holds).toBe(true);
    expect(evaluateLayout(layout('rightOf'), s, geo({ '@e2': right, '@e3': a })).holds).toBe(true);
    expect(evaluateLayout(layout('rightOf'), s, geo({ '@e2': a, '@e3': right })).actual).toBe('"New study" is left of "Search studies" (its right edge is 100 px, the left edge of "Search studies" is 150 px)');
  });

  it('tolerance: a small overlap passes within it and fails beyond it', () => {
    const s = snap([el(2, 'button', 'New study'), el(3, 'searchbox', 'Search studies')]);
    const g = geo({ '@e2': at(box(0, 0, 100, 41)), '@e3': at(box(0, 40, 100, 40)) });
    expect(evaluateLayout(layout('above'), s, g).holds).toBe(true); // 1 px over, default tolerance 2
    expect(evaluateLayout(layout('above', { tolerancePx: 0 }), s, g).holds).toBe(false);
    const g5 = geo({ '@e2': at(box(0, 0, 100, 45)), '@e3': at(box(0, 40, 100, 40)) });
    const v = evaluateLayout(layout('above'), s, g5);
    expect(v.holds).toBe(false);
    expect(v.actual).toContain('overlaps "Search studies" vertically');
    expect(evaluateLayout(layout('above', { tolerancePx: 5 }), s, g5).holds).toBe(true);
  });

  it('maxGapPx bounds the space between the facing edges', () => {
    const s = snap([el(2, 'button', 'New study'), el(3, 'searchbox', 'Search studies')]);
    const g = geo({ '@e2': at(box(0, 0, 100, 40)), '@e3': at(box(0, 100, 100, 40)) }); // gap 60
    expect(evaluateLayout(layout('above', { maxGapPx: 60 }), s, g).holds).toBe(true);
    const v = evaluateLayout(layout('above', { maxGapPx: 16 }), s, g);
    expect(v.holds).toBe(false);
    expect(v.actual).toBe('"New study" is above "Search studies" (its bottom is 40 px, the top of "Search studies" is 100 px), but the gap between them is 60 px (at most 16 px allowed)');
  });

  it('is not applicable, never a pass, when the page was not measured', () => {
    const v = evaluateLayout(layout('above'), WEB, { byRef: new Map(), unavailable: 'this browser cannot measure the page' });
    expect(v).toMatchObject({ holds: false, notApplicable: true, actual: 'this browser cannot measure the page' });
    expect(evaluateLayout(layout('above'), WEB, undefined).notApplicable).toBe(true);
    const half = evaluateLayout(layout('above'), WEB, geo({ '@e2': at(box(0, 0, 10, 10)), '@e3': { found: false } }));
    expect(half.notApplicable).toBe(true);
    expect(half.actual).toContain('"Search studies" was found in the accessibility tree but not measured on the page');
  });
});

describe('layout: reading order and between', () => {
  it('before and after read the snapshot order, not the boxes', () => {
    expect(evaluateLayout(layout('before'), WEB, undefined).holds).toBe(true);
    expect(evaluateLayout(layout('after'), WEB, undefined).holds).toBe(false);
    const v = evaluateLayout(layout('before'), IOS, undefined);
    expect(v.holds).toBe(false);
    expect(v.actual).toBe('"New study" comes after "Search studies" in reading order (it is element 4 and "Search studies" is element 2 of 5)');
    expect(evaluateLayout(layout('after'), IOS, undefined).holds).toBe(true);
  });

  it('adjacent: nothing of heading or landmark between holds; the "Read" heading breaks it', () => {
    const c: LayoutCondition = { kind: 'layout', a: { targetName: 'Search studies' }, b: { targetName: 'Chapter 3-4' }, relation: 'adjacent' };
    expect(evaluateLayout(c, WEB, undefined)).toMatchObject({ holds: true });
    const v = evaluateLayout(c, IOS, undefined);
    expect(v.holds).toBe(false);
    expect(v.actual).toBe('between "Search studies" and "Chapter 3-4": heading "Read"');
  });

  it('adjacent: the default kinds ignore an interactive element, between interactive does not', () => {
    const c: LayoutCondition = { kind: 'layout', a: { targetName: 'New study' }, b: { targetName: 'Chapter 3-4' }, relation: 'adjacent' };
    expect(evaluateLayout(c, WEB, undefined).holds).toBe(true); // the search box lies between, but it is neither a heading nor a landmark
    const strict = evaluateLayout({ ...c, between: ['interactive'] }, WEB, undefined);
    expect(strict.holds).toBe(false);
    expect(strict.actual).toBe('between "New study" and "Chapter 3-4": searchbox "Search studies"');
    expect(evaluateLayout({ ...c, between: ['any'] }, WEB, undefined).holds).toBe(false);
  });

  it('adjacent: a landmark that opens between them counts, one both share does not', () => {
    const s = snap([
      el(1, 'searchbox', 'Search studies', MAIN),
      el(2, 'button', 'Filter', [{ role: 'main' }, { role: 'region', name: 'Read' }]),
      el(3, 'link', 'Chapter 3-4', MAIN),
    ]);
    const c: LayoutCondition = { kind: 'layout', a: { targetName: 'Search studies' }, b: { targetName: 'Chapter 3-4' }, relation: 'adjacent' };
    const v = evaluateLayout(c, s, undefined);
    expect(v.holds).toBe(false);
    expect(v.actual).toBe('between "Search studies" and "Chapter 3-4": region "Read"');
    const a = identify(s.elements);
    expect(betweenIn(s, a[0]!, a[2]!, ['heading'])).toEqual([]);
    // inside one region, with the same landmarks on both ends, nothing opens between them
    const same = snap([el(1, 'searchbox', 'Search studies', MAIN), el(2, 'button', 'Filter', MAIN), el(3, 'link', 'Chapter 3-4', MAIN)]);
    expect(evaluateLayout(c, same, undefined).holds).toBe(true);
  });

  it('adjacent with maxGapPx also reads the boxes', () => {
    const c: LayoutCondition = { kind: 'layout', a: { targetName: 'Search studies' }, b: { targetName: 'Chapter 3-4' }, relation: 'adjacent', maxGapPx: 20 };
    expect(evaluateLayout(c, WEB, WEB_GEO).holds).toBe(true); // 190 to 200: 10 px
    const far = geo({ '@e3': at(box(20, 150, 300, 40)), '@e4': at(box(20, 300, 300, 60)) });
    const v = evaluateLayout(c, WEB, far);
    expect(v.holds).toBe(false);
    expect(v.actual).toBe('the gap between "Search studies" and "Chapter 3-4" is 110 px (at most 20 px allowed)');
    expect(evaluateLayout({ ...c, maxGapPx: 120 }, WEB, far).holds).toBe(true);
  });
});

describe('layout: missing and ambiguous targets', () => {
  it('a missing target fails target_not_found with the usual did-you-mean', () => {
    const v = evaluateLayout(layout('above', { a: { targetName: 'New Study' } }), WEB, WEB_GEO);
    expect(v.holds).toBe(false);
    expect(v.notApplicable).toBeUndefined();
    expect(v.actual).toContain('target_not_found:');
    expect(v.actual).toContain('did you mean "New study"');
  });

  it('a name on several elements fails ambiguous_target, and a locator picks one', () => {
    const s = snap([el(1, 'button', 'New study', [{ role: 'banner' }]), el(2, 'button', 'New study', MAIN), el(3, 'searchbox', 'Search studies')]);
    const v = evaluateLayout(layout('before'), s, undefined);
    expect(v.holds).toBe(false);
    expect(v.actual).toContain('ambiguous_target:');
    const picked = evaluateLayout(layout('before', { a: { targetName: 'New study', locator: { region: [{ role: 'banner' }] } } }), s, undefined);
    expect(picked.holds).toBe(true);
  });
});

describe('size', () => {
  const size = (over: Partial<SizeCondition>): SizeCondition => ({ kind: 'size', target: { targetName: 'Row menu' }, ...over });
  const s = snap([el(1, 'button', 'Row menu'), el(2, 'button', 'New study')]);

  it('minWidthPx and minHeightPx', () => {
    expect(evaluateSize(size({ minWidthPx: 44, minHeightPx: 44 }), s, geo({ '@e1': at(box(0, 0, 44, 44)) })).holds).toBe(true);
    const v = evaluateSize(size({ minWidthPx: 44, minHeightPx: 44 }), s, geo({ '@e1': at(box(0, 0, 32, 40)) }));
    expect(v.holds).toBe(false);
    expect(v.actual).toBe('"Row menu" is 32 px wide (at least 44 px asked for); "Row menu" is 40 px high (at least 44 px asked for)');
  });

  it('maxLines: a wrapping label fails at 1', () => {
    const c = size({ target: { targetName: 'New study' }, maxLines: 1 });
    expect(evaluateSize(c, s, geo({ '@e2': at(box(0, 0, 120, 40), 1) })).holds).toBe(true);
    const v = evaluateSize(c, s, geo({ '@e2': at(box(0, 0, 80, 70), 2) }));
    expect(v.holds).toBe(false);
    expect(v.actual).toBe('"New study" wraps to 2 lines (at most 1 allowed)');
    expect(evaluateSize({ ...c, maxLines: 2 }, s, geo({ '@e2': at(box(0, 0, 80, 70), 2) })).holds).toBe(true);
  });

  it('a line count the page could not give is not a pass', () => {
    const v = evaluateSize(size({ maxLines: 1 }), s, geo({ '@e1': { found: true, box: box(0, 0, 10, 10) } }));
    expect(v).toMatchObject({ holds: false, notApplicable: true });
  });

  it('missing target and unmeasured page', () => {
    expect(evaluateSize(size({ target: { targetName: 'Row menus' }, minWidthPx: 44 }), s, geo({})).actual).toContain('target_not_found:');
    expect(evaluateSize(size({ minWidthPx: 44 }), s, undefined).notApplicable).toBe(true);
  });
});

describe('review fixes', () => {
  const s = snap([el(1, 'button', 'Row menu'), el(2, 'button', 'New study')]);
  it('a size failure is not hidden by a line count that could not be read', () => {
    const c: SizeCondition = { kind: 'size', target: { targetName: 'Row menu' }, minWidthPx: 44, minHeightPx: 44, maxLines: 1 };
    const v = evaluateSize(c, s, geo({ '@e1': { found: true, box: box(0, 0, 32, 32) } }));
    expect(v.holds).toBe(false);
    expect(v.notApplicable).toBeUndefined();
    expect(v.actual).toBe('"Row menu" is 32 px wide (at least 44 px asked for); "Row menu" is 32 px high (at least 44 px asked for); the lines of "Row menu" could not be counted');
    expect(evaluateSize(c, s, geo({ '@e1': { found: true, box: box(0, 0, 44, 44) } })).notApplicable).toBe(true);
  });
  it('an unstable place is not-applicable for a box relation, with the reason; a size is still checked', () => {
    const g = geo({ '@e1': { found: true, box: box(0, 0, 80, 40), unstable: 'is fixed or sticky, so its place depends on the scroll' }, '@e2': at(box(0, 100, 80, 40)) });
    const v = evaluateLayout({ kind: 'layout', a: { targetName: 'Row menu' }, b: { targetName: 'New study' }, relation: 'above' }, s, g);
    expect(v).toMatchObject({ holds: false, notApplicable: true, actual: '"Row menu" is fixed or sticky, so its place depends on the scroll' });
    expect(evaluateSize({ kind: 'size', target: { targetName: 'Row menu' }, minWidthPx: 44 }, s, g).holds).toBe(true);
  });
  it('two names for one element say so', () => {
    const one = snap([el(1, 'button', 'New study')]);
    const v = evaluateLayout({ kind: 'layout', a: { targetName: 'New study' }, b: { targetName: 'New study' }, relation: 'before' }, one, undefined);
    expect(v.actual).toBe('"New study" and "New study" name the same element');
  });
  it('at most 40 elements are probed, and past the cap a check says why it was not measured', async () => {
    const many = snap(Array.from({ length: 50 }, (_, i) => el(i + 1, 'button', `B${String(i)}`)));
    const conds = Array.from({ length: 49 }, (_, i): LayoutCondition => ({ kind: 'layout', a: { targetName: `B${String(i)}` }, b: { targetName: `B${String(i + 1)}` }, relation: 'above' }));
    expect(probeTargetsOf(conds, many)).toHaveLength(40);
    const driver = { layoutFacts: async (t: readonly unknown[]) => t.map(() => at(box(0, 0, 10, 10))) };
    const g = await readGeometry(driver as never, conds, many);
    expect(g!.capped).toBe(true);
    const v = evaluateLayout(conds[48]!, many, g);
    expect(v.notApplicable).toBe(true);
    expect(v.actual).toContain('more than 40 elements');
  });
});

describe('words, probe targets and one read', () => {
  it('describes a layout and a size check in plain words', () => {
    expect(describeLayout(layout('above'))).toBe('"New study" is above "Search studies"');
    expect(describeLayout(layout('before'))).toBe('"New study" comes before "Search studies" in reading order');
    expect(describeLayout({ kind: 'layout', a: { targetName: 'A' }, b: { targetName: 'B' }, relation: 'adjacent', maxGapPx: 16 })).toBe('"A" is next to "B", with no heading or landmark between them, at most 16 px apart');
    expect(describeSize({ kind: 'size', target: { targetName: 'Row menu' }, minWidthPx: 44, minHeightPx: 44 })).toBe('"Row menu" is at least 44 px wide and 44 px high');
    expect(describeSize({ kind: 'size', target: { targetName: 'New study' }, maxLines: 1 })).toBe('"New study" is on one line');
  });

  it('probes each element once, with its place among the same role and name, and only for checks that need boxes', () => {
    const s = snap([el(1, 'button', 'New study', [{ role: 'banner' }]), el(2, 'button', 'New study', MAIN), el(3, 'searchbox', 'Search studies')]);
    const conds = [
      layout('above', { a: { targetName: 'New study', locator: { region: [{ role: 'main' }] } } }),
      { kind: 'size', target: { targetName: 'New study', locator: { region: [{ role: 'main' }] } }, maxLines: 1 } as SizeCondition,
      layout('before'), // reading order only, but ambiguous: contributes nothing
    ];
    expect(probeTargetsOf(conds, s)).toEqual([
      { ref: '@e2', target: { role: 'button', name: 'New study', ordinal: 1 } },
      { ref: '@e3', target: { role: 'searchbox', name: 'Search studies', ordinal: 0 } },
    ]);
    expect(probeTargetsOf([layout('before'), layout('adjacent')], WEB)).toEqual([]);
  });

  it('reads the geometry in ONE call for every target the checks name', async () => {
    const calls: unknown[][] = [];
    const driver = { layoutFacts: async (t: readonly unknown[]) => { calls.push([...t]); return t.map(() => at(box(0, 0, 10, 10))); } };
    const conds = [layout('above'), layout('below'), { kind: 'size', target: { targetName: 'New study' }, maxLines: 1 } as SizeCondition];
    const g = await readGeometry(driver as never, conds, WEB);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toHaveLength(2);
    expect([...g!.byRef.keys()]).toEqual(['@e2', '@e3']);
    expect(await readGeometry(driver as never, [layout('before')], WEB)).toBeUndefined();
    expect(calls).toHaveLength(1);
  });

  it('says so when the browser cannot measure or the read fails', async () => {
    expect((await readGeometry({} as never, [layout('above')], WEB))?.unavailable).toBe('this browser cannot measure the page');
    const boom = await readGeometry({ layoutFacts: async () => { throw new Error('eval timed out'); } } as never, [layout('above')], WEB);
    expect(boom?.unavailable).toBe('the page could not be measured: an error the runner did not expect');
  });

  it('is part of the one condition evaluator', () => {
    const r = evaluateCondition(layout('above'), { state: { url: WEB.url, snapshot: WEB } as never, geometry: WEB_GEO });
    expect(r).toMatchObject({ holds: true, expected: '"New study" is above "Search studies"' });
  });
});
