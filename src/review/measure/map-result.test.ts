import { describe, expect, it } from 'vitest';
import type { CaptureElement } from '../contracts/capture.js';
import { catalogFromRubric, builtInCatalog } from './catalog.js';
import { makeFingerprinter } from './fingerprint.js';
import { identityIndexFrom, mapBundleResult, rateVital, scrubPageText, wcagFromTags } from './map-result.js';
import { boundedJson, parseBundleResult, type BundleResult } from './result.js';

// The bundle's answer becomes observations: axe-core's, Hoʻike's DOM checks, the composition checks on the DOM basis, the web vitals.

const fp = makeFingerprinter({ productId: 'd', screenKey: 's', deviceClass: 'phone' });

function result(over: Partial<BundleResult> = {}): BundleResult {
  return {
    version: 'hoike-measure@abcd1234', url: 'http://x/page', title: 'T', lang: 'en',
    viewport: { w: 390, h: 844, dpr: 3, scrollY: 0, scrollX: 0 }, doc: { w: 390, h: 2000, nodes: 300 },
    checks: [], coverage: [], skipped: [], errors: [], timedOut: [], axe: null,
    layout: { atoms: [], controls: [], dividers: [], truncated: false },
    vitals: null, busy: null, timings: { checksMs: 10, atomsMs: 5, axeMs: 200, totalMs: 220 }, truncated: false, bytes: 1000, ua: 'Mobile', ...over,
  };
}

const elements: CaptureElement[] = [
  { identity: 'button "Save" in main', role: 'button', name: 'Save', box: { x: 16, y: 300, w: 80, h: 30 } },
  { identity: 'button "Cancel" in main', role: 'button', name: 'Cancel', box: { x: 110, y: 300, w: 80, h: 30 } },
  { identity: 'link "More" in main > region "A" #1', role: 'link', name: 'More', box: { x: 16, y: 400, w: 60, h: 20 } },
  { identity: 'link "More" in main > region "B" #2', role: 'link', name: 'More', box: { x: 16, y: 700, w: 60, h: 20 } },
];

describe('parseBundleResult', () => {
  it('returns undefined for something that is not an answer', () => {
    expect(parseBundleResult(null)).toBeUndefined();
    expect(parseBundleResult('nope')).toBeUndefined();
    expect(parseBundleResult({ version: 'x' })).toBeUndefined();
  });

  it('reads what a page sent and drops what has the wrong type, cutting strings and lists', () => {
    const raw = {
      version: 'v'.repeat(100), url: 'u'.repeat(5000), viewport: { w: 390, h: '844', dpr: 3 }, doc: { w: 1, h: 2, nodes: 3 },
      checks: [{ check: 'hk:reflow', outcome: 'fail', summary: 's'.repeat(900), value: { a: { b: { c: { d: { e: 1 } } } }, n: 1 }, box: { x: 1, y: 2, w: 3, h: 4 } }, 'junk', { outcome: 'fail' }, { check: 'hk:names', outcome: 'weird', summary: 'x' }],
      axe: { version: '4.14.0', status: 'ok', violations: [{ id: 'label', impact: 'bogus', tags: ['wcag2a', 7], help: 'h', nodeCount: 'many', nodes: [{ target: ['#a', 3], html: 'h'.repeat(500) }, 'x'] }], incomplete: [], passedRules: 4, stages: [{ name: 'rules', status: 'ok', ms: 10 }, { status: 'ok' }] },
      layout: { atoms: [{ k: 't', x: 1, y: 2, w: 3, h: 4 }, { k: 'zzz' }], controls: [{ label: 'L', box: { x: 0, y: 0, w: 1, h: 1 } }, { label: 'no box' }], dividers: [{ y: 5, x0: 0, x1: 9 }], truncated: 1 },
      vitals: { lcp: { value: 1200 }, cls: { value: 'bad' }, inp: [{ value: 90, at: 5 }, { nothing: true }], timeOrigin: 1000, now: 5000 },
      busy: { active: 2 },
    };
    const r = parseBundleResult(raw)!;
    expect(r.version).toHaveLength(40);
    expect(r.url).toHaveLength(2000);
    expect(r.viewport).toEqual({ w: 390, h: 0, dpr: 3, scrollY: 0, scrollX: 0 });
    expect(r.checks).toHaveLength(2);
    expect(r.checks[0]!.summary).toHaveLength(300);
    expect(r.checks[0]!.value).toEqual({ a: { b: { c: {} } }, n: 1 });
    expect(r.checks[1]!.outcome).toBe('signal');
    expect(r.axe!.violations[0]).toMatchObject({ id: 'label', impact: null, tags: ['wcag2a'], nodeCount: 0 });
    expect(r.axe!.violations[0]!.nodes).toHaveLength(1);
    expect(r.axe!.violations[0]!.nodes[0]!.html).toHaveLength(200);
    expect(r.axe!.stages).toHaveLength(1);
    expect(r.layout.atoms).toHaveLength(1);
    expect(r.layout.controls).toHaveLength(1);
    expect(r.layout.truncated).toBe(false);
    expect(r.vitals).toMatchObject({ lcp: { value: 1200 }, inp: [{ value: 90, at: 5 }], timeOrigin: 1000, now: 5000 });
    expect(r.vitals!.cls).toBeUndefined();
    expect(r.busy).toEqual({ active: 2 });
  });

  it('bounds a JSON value', () => {
    expect(boundedJson({ s: 'x'.repeat(500), list: Array.from({ length: 50 }, (_, i) => i) })).toMatchObject({ s: 'x'.repeat(300) });
    expect((boundedJson(Array.from({ length: 50 }, (_, i) => i)) as number[]).length).toBe(20);
    expect(boundedJson(Number.NaN)).toBeUndefined();
    expect(boundedJson(() => 1)).toBeUndefined();
  });
});

describe('parseBundleResult: axe stages', () => {
  it('keeps every stage of the biggest split (six tag groups, colour contrast and target size)', () => {
    const names = ['rules-1', 'rules-2', 'rules-3', 'rules-4', 'rules-5', 'rules-6', 'color-contrast', 'target-size'];
    const r = parseBundleResult({
      version: 'v', url: 'http://x', viewport: { w: 1, h: 1, dpr: 1 }, doc: { w: 1, h: 1, nodes: 1 },
      axe: { version: '4.14.0', status: 'ok', violations: [], incomplete: [], passedRules: 0, stages: names.map((name) => ({ name, status: 'ok', ms: 5 })) },
    })!;
    expect(r.axe!.stages.map((s) => s.name)).toEqual(names);
  });
});

describe('identities', () => {
  const idx = identityIndexFrom(elements);
  it('finds the snapshot identity by role, name and box', () => {
    expect(idx.resolve({ role: 'button', name: 'Save', box: { x: 16, y: 300, w: 80, h: 30 } })).toBe('button "Save" in main');
    expect(idx.resolve({ role: 'button', name: 'save' })).toBe('button "Save" in main');
  });

  it('tells two controls with one name apart by where they are', () => {
    expect(idx.resolve({ role: 'link', name: 'More', box: { x: 16, y: 700, w: 60, h: 20 } })).toBe('link "More" in main > region "B" #2');
    expect(idx.resolve({ role: 'link', name: 'More' })).toBeUndefined();
    expect(idx.resolve({ role: 'link', name: 'More', box: { x: 300, y: 10, w: 10, h: 10 } })).toBeUndefined();
  });

  it('finds nothing for an unknown element', () => {
    expect(idx.resolve({ role: 'button', name: 'Nope', box: { x: 0, y: 0, w: 10, h: 10 } })).toBeUndefined();
    expect(idx.resolve({ role: 'heading', name: 'Save' })).toBeUndefined();
  });
});

describe('mapBundleResult', () => {
  const ctx = { deviceClass: 'phone' as const, fingerprint: fp, identities: identityIndexFrom(elements) };

  it('turns an axe violation into a fail with its impact, element, requirement and a fingerprint', () => {
    const res = result({ axe: { version: '4.14.0', status: 'ok', passedRules: 30, stages: [{ name: 'rules', status: 'ok', ms: 100 }], violations: [{ id: 'button-name', impact: 'critical', tags: ['wcag2a', 'wcag412'], help: 'Buttons must have discernible text', nodeCount: 1, nodes: [{ target: ['#save'], html: '<button id="save"></button>', role: 'button', name: 'Save', box: { x: 16, y: 300, w: 80, h: 30 } }] }], incomplete: [] } });
    const m = mapBundleResult(res, ctx);
    const o = m.observations.find((x) => x.check === 'axe:button-name')!;
    expect(o).toMatchObject({ outcome: 'fail', impact: 'critical', checkVersion: 'axe-core@4.14.0', identity: 'button "Save" in main', basis: 'dom', implements: ['wcag22:4.1.2'] });
    expect(o.value).toMatchObject({ rule: 'button-name', nodeCount: 1, tags: ['wcag2a', 'wcag412'], target: '#save' });
    expect(o.fingerprint).toBe(fp('UX.ROBUST', 'button "Save" in main'));
    const run = m.observations.find((x) => x.check === 'axe:run')!;
    expect(run).toMatchObject({ outcome: 'pass-summary', value: { count: 30, violations: 1 } });
    expect(m.axe).toEqual({ version: '4.14.0', status: 'ok', violations: 1, incomplete: 0 });
  });

  it('takes the requirements and the category leaf from the rubric when it has the check', () => {
    const cat = catalogFromRubric([{ id: 'axe:button-name', engine: 'axe', version: 'axe-core@4.14.0', measurability: 'D', title: 't', lens: 'accessibility', basis: ['dom'], applies: {}, implements: ['wcag22:4.1.2'], categories: ['UX.ROBUST.NAMES'], autoPropose: true, status: 'active' }]);
    const res = result({ axe: { version: '4.14.0', status: 'ok', passedRules: 1, stages: [], violations: [{ id: 'button-name', impact: 'serious', tags: ['wcag412'], help: 'h', nodeCount: 1, nodes: [{ target: ['#a'] }] }], incomplete: [] } });
    const o = mapBundleResult(res, { ...ctx, catalog: cat }).observations.find((x) => x.check === 'axe:button-name')!;
    expect(o.implements).toEqual(['wcag22:4.1.2']);
    expect(o.fingerprint).toBe(fp('UX.ROBUST.NAMES', '#a'));
  });

  it('derives the success criterion from the axe tags when the rubric has no entry', () => {
    expect(wcagFromTags(['wcag2a', 'wcag143', 'wcag1410', 'best-practice', 'wcag22aa', 'wcag258'])).toEqual(['wcag22:1.4.3', 'wcag22:1.4.10', 'wcag22:2.5.8']);
    const res = result({ axe: { version: '4.14.0', status: 'ok', passedRules: 1, stages: [], violations: [{ id: 'color-contrast', impact: 'serious', tags: ['wcag2aa', 'wcag143'], help: 'h', nodeCount: 1, nodes: [{ target: ['#a'] }] }], incomplete: [] } });
    expect(mapBundleResult(res, ctx).observations.find((x) => x.check === 'axe:color-contrast')!.implements).toEqual(['wcag22:1.4.3']);
  });

  it('keeps incomplete results as incomplete, and reports a timeout, a skip or an error as the run-level observation', () => {
    const inc = result({ axe: { version: '4.14.0', status: 'ok', passedRules: 1, stages: [], violations: [], incomplete: [{ id: 'color-contrast', impact: 'serious', tags: [], help: 'h', nodeCount: 1, nodes: [{ target: ['#a'] }] }] } });
    expect(mapBundleResult(inc, ctx).observations.find((x) => x.check === 'axe:color-contrast')!.outcome).toBe('incomplete');
    const timed = mapBundleResult(result({ axe: { version: '4.14.0', status: 'timeout', passedRules: 0, stages: [{ name: 'color-contrast', status: 'timeout' }], violations: [], incomplete: [], reason: 'ran out' } }), ctx);
    expect(timed.observations.find((x) => x.check === 'axe:run')).toMatchObject({ outcome: 'timeout', value: { status: 'timeout' } });
    const skipped = mapBundleResult(result({ axe: { version: '4.14.0', status: 'skipped', passedRules: 0, stages: [], violations: [], incomplete: [], reason: 'The page has 9000 elements', nodes: 9000 } }), ctx);
    expect(skipped.observations.find((x) => x.check === 'axe:run')).toMatchObject({ outcome: 'timeout', value: { nodes: 9000 } });
    const err = mapBundleResult(result({ axe: { version: '4.14.0', status: 'error', passedRules: 0, stages: [], violations: [], incomplete: [] } }), ctx);
    expect(err.observations.find((x) => x.check === 'axe:run')!.outcome).toBe('incomplete');
  });

  it('reports a check that was cut off, or never started, as a timeout, and a busy axe-core as the run-level timeout', () => {
    const res = result({
      coverage: [{ check: 'hk:reflow', examined: 120, count: 0, ms: 90, partial: true }, { check: 'hk:input-font', examined: 2, count: 0, ms: 1 }],
      timedOut: [
        { check: 'hk:reflow', reason: 'partial: it was cut off after 90 ms with 120 elements examined' },
        { check: 'hk:names', reason: 'not started: the checks had used their 1500 ms' },
        { check: 'layout', reason: 'partial: the boxes of the first screen were cut off after 700 ms' },
      ],
      axe: { version: '4.14.0', status: 'busy', passedRules: 0, stages: [], violations: [], incomplete: [], reason: 'axe-core from an earlier capture of this page is still running in it, so it was not started again.' },
    });
    const out = mapBundleResult(res, ctx).observations;
    // The cut-off check found nothing, but it did not pass: no "found nothing" summary for it, and the timeout instead.
    expect(out.filter((x) => x.check === 'hk:reflow').map((x) => x.outcome)).toEqual(['timeout']);
    expect(out.find((x) => x.check === 'hk:input-font')!.outcome).toBe('pass-summary');
    expect(out.find((x) => x.check === 'hk:names')).toMatchObject({ outcome: 'timeout', value: { reason: expect.stringMatching(/not started/) } });
    // The layout is not a rubric check: it is the capture's, with the part named.
    expect(out.find((x) => x.check === 'hk:capture')).toMatchObject({ outcome: 'timeout', value: { part: 'layout' } });
    expect(out.find((x) => x.check === 'axe:run')).toMatchObject({ outcome: 'timeout', value: { status: 'busy' } });
    for (const x of out) expect(x.fingerprint).toMatch(/^[0-9a-f]{64}$/);
  });

  it('maps a Hoʻike DOM check with its identity, requirements and threshold; a clean check becomes a pass summary; an error is incomplete', () => {
    const res = result({
      checks: [{ check: 'hk:target-size', outcome: 'fail', role: 'button', name: 'Cancel', selector: 'button:nth-of-type(2)', box: { x: 110, y: 300, w: 20, h: 20 }, value: { w: 20, h: 20 }, threshold: { min: 24 }, summary: 'button "Cancel" is 20 by 20 px.' }],
      coverage: [{ check: 'hk:target-size', examined: 4, count: 1, ms: 3 }, { check: 'hk:input-font', examined: 2, count: 0, ms: 1 }],
      errors: [{ check: 'hk:nesting', error: 'boom' }],
    });
    const m = mapBundleResult(res, ctx);
    const t = m.observations.find((o) => o.check === 'hk:target-size')!;
    expect(t).toMatchObject({ outcome: 'fail', identity: 'button "Cancel" in main', checkVersion: 'hoike-measure@abcd1234', threshold: { min: 24 } });
    expect(t.implements).toContain('wcag22:2.5.8');
    expect(t.fingerprint).toBe(fp('UX.INPUT.TARGETS', 'button "Cancel" in main'));
    expect(m.observations.find((o) => o.check === 'hk:input-font')).toMatchObject({ outcome: 'pass-summary', value: { count: 2 } });
    expect(m.observations.find((o) => o.check === 'hk:nesting')).toMatchObject({ outcome: 'incomplete', value: { error: 'boom' } });
  });

  it('anchors an element the snapshot does not know by role, name and landmark, else by its selector', () => {
    const res = result({ checks: [{ check: 'hk:names', outcome: 'signal', role: 'link', name: 'Click here', landmark: 'main', selector: 'a:nth-of-type(9)', summary: 's' }, { check: 'hk:reflow', outcome: 'fail', selector: 'div > p', summary: 'r' }] });
    const m = mapBundleResult(res, ctx);
    expect(m.observations.find((o) => o.check === 'hk:names')!.fingerprint).toBe(fp('UX.ROBUST.NAMES', 'link "Click here" in main'));
    expect(m.observations.find((o) => o.check === 'hk:reflow')!.fingerprint).toBe(fp('UX.MOBILE.REFLOW', 'div > p'));
  });

  it('passes the bundle\'s skipped checks along with the composition checks\' skips', () => {
    const m = mapBundleResult(result({ skipped: [{ check: 'hk:tokens', reason: 'no design token set was loaded' }] }), ctx);
    expect(m.skipped).toContainEqual({ check: 'hk:tokens', reason: 'no design token set was loaded' });
    expect(m.skipped.some((s) => s.check === 'hk:header-bands')).toBe(true);
  });

  it('runs the composition checks on the DOM basis from the atoms, and flags duplicate controls it can see', () => {
    const res = result({
      layout: {
        atoms: [
          { k: 'c', x: 335, y: 128, w: 40, h: 30, ct: 'icon', role: 'button', name: 'New conversation', dest: '/new' },
          { k: 'c', x: 16, y: 257, w: 138, h: 44, ct: 'outlined', role: 'button', name: '+ New conversation', dest: '/new' },
          { k: 't', x: 16, y: 330, w: 259, h: 14 }, { k: 't', x: 322, y: 330, w: 51, h: 11 },
          { k: 't', x: 16, y: 378, w: 274, h: 14 }, { k: 't', x: 328, y: 378, w: 45, h: 11 },
        ],
        controls: [{ label: 'New conversation', role: 'button', destination: '/new', box: { x: 335, y: 128, w: 40, h: 30 } }, { label: '+ New conversation', role: 'button', destination: '/new', box: { x: 16, y: 257, w: 138, h: 44 } }],
        dividers: [], truncated: false,
      },
    });
    const m = mapBundleResult(res, ctx);
    const dom = m.observations.filter((o) => o.basis === 'dom' && o.check.startsWith('hk:') && ['hk:duplicate-actions', 'hk:lonely-control', 'hk:row-structure', 'hk:dead-space'].includes(o.check));
    expect(dom.find((o) => o.check === 'hk:duplicate-actions')).toMatchObject({ outcome: 'signal', value: { count: 2 } });
    expect(dom.find((o) => o.check === 'hk:lonely-control')).toMatchObject({ outcome: 'signal', value: { band: 1 } });
    expect(dom.find((o) => o.check === 'hk:row-structure')!.value).toMatchObject({ rows: 2 });
    expect(m.layout.width).toBe(390);
  });

  it('rates the web vitals and reports only the interactions since the last read, in the same document', () => {
    const res = result({ vitals: { lcp: { value: 3100, target: 'img.hero' }, cls: { value: 0.02 }, fcp: { value: 900 }, ttfb: { value: 300 }, inp: [{ value: 450, at: 800, target: 'button#a' }, { value: 90, at: 4000, target: 'button#b' }], timeOrigin: 1000, now: 5000 } });
    const all = mapBundleResult(res, ctx);
    expect(all.vitals).toEqual({ lcpMs: 3100, cls: 0.02, fcpMs: 900, ttfbMs: 300, inpMs: 450 });
    expect(all.observations.find((o) => o.check === 'wv:lcp')).toMatchObject({ outcome: 'signal', value: { ms: 3100, rating: 'needs-improvement', target: 'img.hero' } });
    expect(all.observations.find((o) => o.check === 'wv:cls')).toMatchObject({ outcome: 'pass-summary', value: { cls: 0.02, rating: 'good' } });
    expect(all.inpMark).toEqual({ timeOrigin: 1000, at: 5000 });
    const later = mapBundleResult(res, ctx, { timeOrigin: 1000, at: 1000 });
    expect(later.vitals!.inpMs).toBe(90);
    const nextDoc = mapBundleResult(res, ctx, { timeOrigin: 999999, at: 1000 }); // a new document: every interaction is this step's
    expect(nextDoc.vitals!.inpMs).toBe(450);
    const none = mapBundleResult(res, ctx, { timeOrigin: 1000, at: 4500 });
    expect(none.vitals!.inpMs).toBeUndefined();
    expect(none.observations.some((o) => o.check === 'wv:inp')).toBe(false);
    expect(rateVital('inp', 200)).toBe('good');
    expect(rateVital('inp', 501)).toBe('poor');
    expect(rateVital('cls', 0.25)).toBe('needs-improvement');
  });

  it('scrubs credentials, e-mail addresses and phone numbers from page text, in summaries and values', () => {
    expect(scrubPageText('mail sam@example.com or call (843) 555-0123, token=abc123secret')).toBe('mail [email] or call [phone], token=[redacted]');
    const res = result({ checks: [{ check: 'hk:names', outcome: 'signal', role: 'link', name: 'sam@example.com', selector: 'a', summary: 'link "sam@example.com" says nothing' }] });
    const o = mapBundleResult(res, ctx).observations.find((x) => x.check === 'hk:names')!;
    expect(o.summary).not.toMatch(/@example/);
  });

  it('uses the built-in catalog by default and never emits a fingerprint that is not 64 hex', () => {
    const m = mapBundleResult(result({ checks: [{ check: 'hk:reflow', outcome: 'fail', summary: 'x' }], coverage: [{ check: 'hk:nesting', examined: 1, count: 0, ms: 1 }] }), { deviceClass: 'phone', fingerprint: fp });
    for (const o of m.observations) expect(o.fingerprint).toMatch(/^[0-9a-f]{64}$/);
    expect(builtInCatalog.get('hk:reflow')).toBeDefined();
  });
});
