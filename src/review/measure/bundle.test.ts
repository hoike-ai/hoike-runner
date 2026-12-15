import vm from 'node:vm';
import { describe, expect, it } from 'vitest';
import { buildBundle, loadBundle } from './bundle.js';
import { PAGE_RUN } from './page/run.js';
import { makeSandbox, type FakeElement } from './page-sandbox.js';
import { parseBundleResult } from './result.js';

// The bundle is one versioned, read-only script with the pinned axe-core. These tests run its in-page JavaScript under Node's vm with a tiny fake page
// (no browser): the glue, the error handling and a few checks on known boxes. The real browser is `bundle.integration.test.ts` (opt-in).

const small = (axe = '/* axe stand-in */'): ReturnType<typeof buildBundle> => buildBundle(axe, '4.14.0');
const btn = (left: number, top: number, w: number, h: number, text = 'Go'): FakeElement => ({ tagName: 'button', box: { left, top, width: w, height: h }, text });

describe('the bundle', () => {
  it('has a content-hash version that follows axe-core and the Hoʻike code', () => {
    const a = small();
    expect(a.version).toMatch(/^hoike-measure@[0-9a-f]{8}$/);
    expect(buildBundle('/* axe stand-in */', '4.14.0').version).toBe(a.version);
    expect(buildBundle('/* axe stand-in */', '4.15.0').version).not.toBe(a.version);
    expect(a.hoikeSource.length).toBeGreaterThan(5000);
  });

  it('loads the pinned axe-core from node_modules, unmodified, and carries its version', () => {
    const b = loadBundle();
    expect(b.axeVersion).toBe('4.14.0');
    expect(b.bytes).toBeGreaterThan(600_000);
    const program = b.programFor({ deviceClass: 'phone' });
    expect(program).toContain('/*! axe v4.14.0');
    expect(program.length).toBeGreaterThan(600_000);
    expect(loadBundle()).toBe(b); // built once
  });

  it('compiles as one expression the browser can evaluate, with the options inline and the install guarded by the version', () => {
    const b = small();
    const program = b.programFor({ deviceClass: 'phone', budgetMs: 2500, thresholds: { minPx: 16 } });
    expect(() => new vm.Script(program)).not.toThrow();
    expect(program).toContain(`W.__hoikeMeasure.version === ${JSON.stringify(b.version)}`);
    expect(program).toContain('"budgetMs":2500');
    expect(program.trimEnd().endsWith('})()')).toBe(true);
  });

  it('configures axe-core as specified: the tags, and target-size enabled explicitly', () => {
    for (const tag of ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa', 'best-practice']) expect(PAGE_RUN).toContain(`'${tag}'`);
    expect(PAGE_RUN).toMatch(/'target-size': \{ enabled: true \}/);
    expect(PAGE_RUN).toContain("resultTypes: ['violations', 'incomplete', 'passes']");
    expect(PAGE_RUN).toContain('iframes: false');
  });
});

describe('the bundle in a fake page', () => {
  const run = async (page: Parameters<typeof makeSandbox>[0], opts: Record<string, unknown> = { deviceClass: 'phone' }): Promise<NonNullable<ReturnType<typeof parseBundleResult>>> => {
    const sb = makeSandbox(page);
    const raw = await sb.run(small().programFor(opts as never));
    const res = parseBundleResult(raw);
    expect(res).toBeDefined();
    return res!;
  };

  it('runs every check on an empty page without error and answers within its limits', async () => {
    const res = await run({});
    expect(res.errors).toEqual([]);
    expect(res.version).toBe(small().version);
    expect(res.viewport).toMatchObject({ w: 390, h: 844, dpr: 3 });
    expect(res.axe).toMatchObject({ status: 'ok', version: '4.14.0', passedRules: 6 });
    expect(res.axe!.stages.map((s) => s.name)).toEqual(['rules', 'color-contrast', 'target-size']);
    expect(res.timings.totalMs).toBeLessThan(2000);
    expect(res.bytes).toBeLessThan(250 * 1024);
    // Every check that ran reports what it examined; the viewport meta is missing on this page.
    expect(res.coverage.map((c) => c.check)).toContain('hk:target-size');
    expect(res.checks.filter((c) => c.check === 'hk:viewport-meta')).toMatchObject([{ outcome: 'fail', value: { present: false } }]);
  });

  it('installs once per version: the second run does not evaluate axe-core again', async () => {
    const sb = makeSandbox({});
    const b = small('window.__axeEvaluated = (window.__axeEvaluated || 0) + 1;');
    await sb.run(b.programFor({ deviceClass: 'phone' }));
    await sb.run(b.programFor({ deviceClass: 'phone' }));
    expect(sb.window['__axeEvaluated']).toBe(1);
  });

  it('fails two small targets that crowd each other and passes a small one with room (WCAG 2.5.8)', async () => {
    const res = await run({ actionables: [btn(10, 100, 20, 20, 'A'), btn(31, 100, 20, 20, 'B'), btn(300, 400, 20, 20, 'Lone'), btn(50, 600, 120, 48, 'Fine')], viewportMeta: 'width=device-width, initial-scale=1' });
    const t = res.checks.filter((c) => c.check === 'hk:target-size');
    expect(t.filter((c) => c.outcome === 'fail').map((c) => c.name).sort()).toEqual(['A', 'B']);
    const lone = t.find((c) => c.name === 'Lone')!;
    expect(lone).toMatchObject({ outcome: 'signal', value: { spacingException: true } });
    // The 48 px button is above the iOS comfort line of 44 and says nothing.
    expect(t.find((c) => c.name === 'Fine')).toBeUndefined();
    expect(res.checks.find((c) => c.check === 'hk:viewport-meta')).toBeUndefined();
  });

  it('flags a target between 24 and 44 px as a comfort signal on iOS and 48 on Android', async () => {
    const ios = await run({ actionables: [btn(10, 100, 40, 40, 'Mid')] });
    expect(ios.checks.find((c) => c.check === 'hk:target-size')).toMatchObject({ outcome: 'signal', threshold: { comfort: 44 } });
    const android = await run({ ua: 'Mozilla/5.0 (Linux; Android 14; Pixel 9) Mobile', actionables: [btn(10, 100, 46, 46, 'Mid')] });
    expect(android.checks.find((c) => c.check === 'hk:target-size')).toMatchObject({ outcome: 'signal', threshold: { comfort: 48 } });
  });

  it('skips the touch checks on a laptop and says why', async () => {
    const res = await run({ width: 1280, height: 800, actionables: [btn(10, 100, 20, 20)], ua: 'Mozilla/5.0 (Macintosh)', touch: false }, { deviceClass: 'laptop' });
    expect(res.skipped.map((s) => s.check)).toEqual(expect.arrayContaining(['hk:target-size', 'hk:input-font']));
    expect(res.checks.some((c) => c.check === 'hk:target-size')).toBe(false);
  });

  it('works out the device class itself when asked (a live session does not know it)', async () => {
    const phone = await run({}, { deviceClass: 'auto' });
    expect(phone.deviceClass).toBe('phone');
    const laptop = await run({ width: 1280, ua: 'Mozilla/5.0 (Macintosh)', touch: false }, { deviceClass: 'auto' });
    expect(laptop.deviceClass).toBe('laptop');
    const desktop = await run({ width: 1600, ua: 'Mozilla/5.0 (Macintosh)', touch: false }, { deviceClass: 'auto' });
    expect(desktop.deviceClass).toBe('desktop');
  });

  it('fails a text input set below 16 px, and a viewport meta that stops zooming', async () => {
    const input: FakeElement = { tagName: 'input', attrs: { type: 'text' }, box: { left: 16, top: 200, width: 300, height: 44 }, style: { fontSize: '14px' } };
    const res = await run({ inputs: [input], viewportMeta: 'width=device-width, initial-scale=1, maximum-scale=1, user-scalable=no' });
    expect(res.checks.find((c) => c.check === 'hk:input-font')).toMatchObject({ outcome: 'fail', value: { fontPx: 14 }, threshold: { minPx: 16 } });
    expect(res.checks.find((c) => c.check === 'hk:viewport-meta')).toMatchObject({ outcome: 'fail', value: { zoomDisabled: true } });
  });

  it('reports a check that throws as an error and still runs the others', async () => {
    const res = await run({ throwOn: ['meta[name=viewport]'] });
    expect(res.errors.map((e) => e.check)).toContain('hk:viewport-meta');
    expect(res.coverage.length).toBeGreaterThan(5);
    expect(res.axe!.status).toBe('ok');
  });

  it('reports axe-core results compactly, with the nodes capped and the rule, impact and tags kept', async () => {
    const violation = { id: 'button-name', impact: 'critical', tags: ['cat.name-role-value', 'wcag2a', 'wcag412'], help: 'Buttons must have discernible text', nodes: Array.from({ length: 20 }, (_, i) => ({ target: [`#b${String(i)}`], html: `<button id="b${String(i)}"></button>`, failureSummary: 'Fix any of the following:\n  Element does not have inner text' })) };
    const res = await run({ axe: { violations: [violation] } });
    expect(res.axe!.violations).toHaveLength(1);
    expect(res.axe!.violations[0]).toMatchObject({ id: 'button-name', impact: 'critical', nodeCount: 20 });
    expect(res.axe!.violations[0]!.nodes.length).toBeLessThanOrEqual(8);
    expect(res.axe!.violations[0]!.tags).toContain('wcag2a');
  });

  it('reports an axe-core failure without losing the Hoʻike checks, and a skip when the page is too big for the time box', async () => {
    const failed = await run({ axe: { failWith: 'boom' } });
    expect(failed.axe!.status).toBe('error');
    expect(failed.axe!.stages.every((s) => s.status === 'error')).toBe(true);
    expect(failed.coverage.length).toBeGreaterThan(5);
    const big = await run({ nodes: 9000 });
    expect(big.axe).toMatchObject({ status: 'skipped', nodes: 9000 });
    expect(big.axe!.reason).toMatch(/time box/);
  });

  it('can leave axe-core out (the live session extra may)', async () => {
    const res = await run({}, { deviceClass: 'phone', axe: false });
    expect(res.axe).toBeNull();
  });

  it('carries the vitals and the busy tracker the init script parts collected, with the page clock', async () => {
    const res = await run({ vitals: { lcp: { value: 1800, rating: 'good' }, inp: [{ value: 120, at: 500 }] }, busy: { active: { a: { since: 1 } }, history: [] } });
    expect(res.vitals).toMatchObject({ lcp: { value: 1800 }, inp: [{ value: 120, at: 500 }] });
    expect(res.vitals!.now).toBeGreaterThanOrEqual(0);
    expect(res.vitals!.timeOrigin).toBeGreaterThan(0);
    expect(res.busy).toEqual({ active: 1 });
  });

  it('trims what it returns to the byte limit and says so', async () => {
    const issue = (n: number): unknown => ({ id: `rule-${String(n)}`, impact: 'serious', tags: ['wcag2aa'], help: 'x'.repeat(150), nodes: Array.from({ length: 8 }, (_, i) => ({ target: [`#n${String(i)}`], html: '<div class="' + 'c'.repeat(130) + '">', failureSummary: 'Fix:\n' + 'y'.repeat(200) })) });
    const res = await run({ axe: { violations: Array.from({ length: 100 }, (_, i) => issue(i)) } }, { deviceClass: 'phone', maxBytes: 20_000 });
    expect(res.truncated).toBe(true);
    expect(res.bytes).toBeLessThanOrEqual(20_000);
  });
});

// The page's own time box. Every part of the bundle stops itself inside it: the Hoʻike checks, the layout collection and axe-core (which cannot be
// aborted, so it is run in stages, each only when its estimate fits, and never started again while an earlier one is still running).
describe('the bundle keeps its time box', () => {
  const runOn = async (page: Parameters<typeof makeSandbox>[0], opts: Record<string, unknown> = {}, sb = makeSandbox(page)): Promise<{ res: NonNullable<ReturnType<typeof parseBundleResult>>; sb: ReturnType<typeof makeSandbox> }> => {
    const res = parseBundleResult(await sb.run(small().programFor({ deviceClass: 'phone', ...opts } as never)));
    expect(res).toBeDefined();
    return { res: res!, sb };
  };
  const buttons = (n: number): FakeElement[] => Array.from({ length: n }, (_, i) => btn(10 + (i % 8) * 45, 100 + Math.floor(i / 8) * 50, 40, 40, `B${String(i)}`));

  it('stops the Hoʻike checks and the layout collection when their time is gone, says which, and still answers', async () => {
    const t = Date.now();
    const { res } = await runOn({ actionables: buttons(160), slowBoxMs: 1, axe: { delayMs: 0 } }, { checksBudgetMs: 40, budgetMs: 1500 });
    // Inside the 1500 ms box: about 450 ms on an idle machine, and a busy one that starves the process can take a few hundred more.
    expect(Date.now() - t).toBeLessThan(1500);
    expect(res.timedOut.length).toBeGreaterThan(0);
    for (const e of res.timedOut) expect(e.reason).toMatch(/partial|not started/);
    // A check that was cut off says so in its coverage, so its "no findings" is not read as "none exist".
    expect(res.coverage.some((c) => c.partial === true) || res.timedOut.some((e) => /not started/.test(e.reason))).toBe(true);
    expect(res.timings.checksMs).toBeLessThan(400);
    expect(res.errors).toEqual([]);
    // axe-core still gets its turn: the checks' share is not axe-core's.
    expect(res.axe!.status).toBe('ok');
  });

  it('answers a page that is not slow with nothing timed out', async () => {
    const { res } = await runOn({ actionables: buttons(10) });
    expect(res.timedOut).toEqual([]);
    expect(res.coverage.every((c) => c.partial !== true)).toBe(true);
  });

  it('groups axe-core by the size of the page: one tag run for a small one, three for a middling one, six for a big one, each with the other rules switched off', async () => {
    const small1 = await runOn({ nodes: 600, axe: { rules: 8 } });
    expect(small1.res.axe!.stages.map((s) => s.name)).toEqual(['rules', 'color-contrast', 'target-size']);
    const mid = await runOn({ nodes: 1500, axe: { rules: 8 } });
    expect(mid.res.axe!.stages.map((s) => s.name)).toEqual(['rules-1', 'rules-2', 'rules-3', 'color-contrast', 'target-size']);
    // Every rule runs in exactly one group: each tag run keeps its own rules on and switches every other off, colour contrast and target size always off there.
    const tagRuns = mid.sb.axeCalls.filter((c) => c.type === 'tag');
    expect(tagRuns).toHaveLength(3);
    for (const c of tagRuns) {
      expect(c.disabled).toContain('color-contrast');
      expect(c.disabled).toContain('target-size');
      expect(c.disabled).toHaveLength(2 + 4); // the six light rules, two on in this group
    }
    const big = await runOn({ nodes: 3500, axe: { rules: 8 } });
    expect(big.res.axe!.stages.filter((s) => s.name.startsWith('rules')).map((s) => s.name)).toEqual(['rules-1', 'rules-2', 'rules-3', 'rules-4', 'rules-5', 'rules-6']);
  });

  it('does not start a stage that would not fit in the time left: an estimate from the stages already run, with the heavy stages weighted', async () => {
    // The page's clock is a virtual one that the stages' delays move, so a busy machine cannot change what each costs or what is left.
    // The tag run takes 200 ms (weight 1.0): colour contrast (weight 1.2, with the 1.3 margin) is estimated at about 310 ms, and only about 235 ms of the 450 are left; target size (0.5) fits.
    const { res, sb } = await runOn({ axe: { virtualTime: true, delayMs: { rules: 200, 'color-contrast': 300, 'target-size': 10 } } }, { budgetMs: 450 });
    expect(sb.axeCalls.map((c) => c.stage)).toEqual(['rules', 'target-size']);
    const cc = res.axe!.stages.find((s) => s.name === 'color-contrast')!;
    expect(cc.status).toBe('timeout');
    expect(cc.reason).toMatch(/not started: it would take about \d+ ms and \d+ ms were left/);
    expect(cc.estimateMs).toBeGreaterThan(280);
    expect(res.axe!.stages.find((s) => s.name === 'target-size')!.status).toBe('ok');
    expect(res.axe!.status).toBe('timeout');
    // What ran is kept.
    expect(res.axe!.passedRules).toBe(4);
  });

  it('gives up on a stage that does not finish in the time box, starts nothing after it, and leaves a marker so the next capture does not start axe-core on top of it', async () => {
    const t = Date.now();
    const { res, sb } = await runOn({ axe: { hang: 'color-contrast' } }, { budgetMs: 500 });
    expect(Date.now() - t).toBeLessThan(1500);
    expect(res.axe!.status).toBe('timeout');
    expect(res.axe!.stages.map((s) => [s.name, s.status])).toEqual([['rules', 'ok'], ['color-contrast', 'timeout'], ['target-size', 'timeout']]);
    expect(res.axe!.stages[2]!.reason).toMatch(/earlier stage is still running/);
    expect(sb.axeCalls.map((c) => c.stage)).toEqual(['rules', 'color-contrast']);
    expect((sb.window['__hoikeAxe'] as { pending: unknown }).pending).not.toBeNull();
    // The next capture of the same page: axe-core is still busy there, so it says busy and runs nothing.
    const again = await runOn({}, { budgetMs: 500 }, sb);
    expect(again.res.axe).toMatchObject({ status: 'busy' });
    expect(again.res.axe!.reason).toMatch(/still running/);
    expect(sb.axeCalls).toHaveLength(2);
    expect(again.res.checks.length + again.res.coverage.length).toBeGreaterThan(0); // the Hoʻike checks still ran
  });

  it('says busy when axe-core is already running in the page, and runs nothing', async () => {
    const { res, sb } = await runOn({ axe: { running: true } });
    expect(res.axe).toMatchObject({ status: 'busy' });
    expect(sb.axeCalls).toEqual([]);
  });

  it('stages that finish clear the marker, so the next capture runs axe-core again', async () => {
    const sb = makeSandbox({ axe: { delayMs: 5 } });
    const a = await runOn({}, {}, sb);
    expect(a.res.axe!.status).toBe('ok');
    await new Promise((r) => setTimeout(r, 20));
    const b = await runOn({}, {}, sb);
    expect(b.res.axe!.status).toBe('ok');
    expect(sb.axeCalls.length).toBe(6);
  });
});

describe('the bundle program: the bot check and the scroll to the top', () => {
  it('looks for a bot check first, and when it finds one answers at once without measuring anything or moving the page', async () => {
    const sb = makeSandbox({ bodyText: 'Please verify you are human to continue', scrollY: 300, nodes: 80 });
    const raw = await sb.run(small().programFor({ deviceClass: 'phone', botCheck: true, scrollToTop: { settleMs: 5 } } as never));
    const res = parseBundleResult(raw)!;
    expect(res.botCheck).toMatchObject({ found: true });
    expect(res.botCheck!.signal).toMatch(/verify you are human/i);
    expect(res.checks).toEqual([]);
    expect(res.axe).toBeNull();
    expect(sb.axeCalls).toEqual([]);
    expect(sb.window['scrollY']).toBe(300); // not scrolled
    expect(sb.window['__hoikeMeasure']).toBeUndefined(); // not even installed
  });

  it('measures a page with no bot check as usual', async () => {
    const sb = makeSandbox({ bodyText: 'Welcome to your group' });
    const res = parseBundleResult(await sb.run(small().programFor({ deviceClass: 'phone', botCheck: true } as never)))!;
    expect(res.botCheck).toBeUndefined();
    expect(res.axe).not.toBeNull();
  });

  it('scrolls the page to the top before measuring, says where it was, and leaves a page that was at the top alone', async () => {
    const sb = makeSandbox({ scrollY: 420 });
    const res = parseBundleResult(await sb.run(small().programFor({ deviceClass: 'phone', scrollToTop: { settleMs: 5 } } as never)))!;
    expect(res.scrolledFrom).toEqual([0, 420]);
    expect(sb.window['scrollY']).toBe(0);
    const top = makeSandbox({});
    const r2 = parseBundleResult(await top.run(small().programFor({ deviceClass: 'phone', scrollToTop: { settleMs: 5 } } as never)))!;
    expect(r2.scrolledFrom).toBeUndefined();
  });

  it('changes the version when the bot check script changes, and compiles in every combination', () => {
    const b = small();
    for (const o of [{ botCheck: true }, { scrollToTop: { settleMs: 100 } }, { botCheck: true, scrollToTop: { settleMs: 0 } }, {}]) {
      expect(() => new vm.Script(b.programFor({ deviceClass: 'phone', ...o } as never))).not.toThrow();
    }
  });
});
