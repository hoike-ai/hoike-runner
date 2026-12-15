import { describe, expect, it } from 'vitest';
import type { A11ySnapshot, BrowserDriver, ReviewBatchOptions, ReviewCommand, ReviewCommandResult } from '../../core/driver.js';
import { buildBundle } from './bundle.js';
import { runSessionChecks } from './session-checks.js';

// The session's `checks` extra runs the bundle on the page as it is. Its one browser command has a watchdog budget of its own, sized to the
// bundle's time box, so a slow page cannot make the stall watchdog close the author's browser.

const BUNDLE = buildBundle('/* axe */', '4.14.0');
const snapshot: A11ySnapshot = { url: 'http://app.test/groups/1', sig: 's', elements: [], text: [] };

function answer(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    version: BUNDLE.version, url: 'http://app.test/groups/1', title: 'T', lang: 'en',
    viewport: { w: 390, h: 844, dpr: 2, scrollY: 0, scrollX: 0 }, doc: { w: 390, h: 1200, nodes: 200 },
    checks: [], coverage: [{ check: 'hk:input-font', examined: 2, count: 0, ms: 1 }], skipped: [], errors: [], timedOut: [],
    axe: { version: '4.14.0', status: 'ok', violations: [], incomplete: [], passedRules: 4, stages: [] },
    layout: { atoms: [], controls: [], dividers: [], truncated: false }, vitals: null, busy: null, timings: { totalMs: 50 }, truncated: false, bytes: 900, ua: 'iPhone Mobile', ...over,
  };
}

function driver(value: unknown, seen: ReviewCommand[][] = [], options: Array<ReviewBatchOptions | undefined> = []): BrowserDriver {
  return {
    open: async () => undefined, applyAuth: async () => undefined, snapshot: async () => snapshot, dispatch: async () => undefined, close: async () => undefined,
    reviewBatch: async (commands, opts): Promise<ReviewCommandResult[]> => { seen.push([...commands]); options.push(opts); return [{ ok: true, value }]; },
  };
}

describe('runSessionChecks', () => {
  it('gives its one browser command a budget of the bundle\'s time box and a margin, and runs the bundle with that time box', async () => {
    const seen: ReviewCommand[][] = [];
    const options: Array<ReviewBatchOptions | undefined> = [];
    await runSessionChecks(driver(answer(), seen, options), snapshot, { bundle: BUNDLE });
    expect(seen).toHaveLength(1);
    expect(seen[0]).toHaveLength(1);
    expect(seen[0]![0]).toMatchObject({ kind: 'eval', budgetMs: 3000 + 1500 });
    expect(options).toEqual([{ stallMs: 8_000 }]); // handed to the watchdog's options (lane P's shape): 2 s + 4.5 s is under the watchdog's own 8 s, which is the least it gets
    expect((seen[0]![0] as { script: string }).script).toContain('"budgetMs":3000');
    expect((seen[0]![0] as { script: string }).script).not.toContain('"botCheck"');
    const seen2: ReviewCommand[][] = [];
    await runSessionChecks(driver(answer(), seen2), snapshot, { bundle: BUNDLE, budgetMs: 2000, axe: false });
    expect(seen2[0]![0]).toMatchObject({ budgetMs: 2000 + 1500 });
    expect((seen2[0]![0] as { script: string }).script).toContain('"axe":false');
  });

  it('lists a check that ran out of time as a timeout, ahead of the signals, and does not count it as passed', async () => {
    const out = await runSessionChecks(driver(answer({
      coverage: [{ check: 'hk:reflow', examined: 90, count: 0, ms: 80, partial: true }, { check: 'hk:input-font', examined: 2, count: 0, ms: 1 }],
      timedOut: [{ check: 'hk:reflow', reason: 'partial: it was cut off after 80 ms with 90 elements examined' }],
      checks: [{ check: 'hk:target-size', outcome: 'signal', role: 'button', name: 'Save', box: { x: 1, y: 1, w: 40, h: 40 }, summary: 'button "Save" is 40 by 40 px.' }],
    })), snapshot, { bundle: BUNDLE });
    expect(out.observations.map((o) => [o.check, o.outcome])).toEqual([['hk:reflow', 'timeout'], ['hk:target-size', 'signal']]);
    expect(out.passed).toBe(2); // the clean input-font check and axe-core's run; the cut-off reflow check is not among them
  });

  it('throws what the browser throws, for the extra to report as unavailable (it never fails the step)', async () => {
    const dead: BrowserDriver = { ...driver(answer()), reviewBatch: async () => { throw Object.assign(new Error('the browser was closed'), { name: 'BrowserClosedError' }); } };
    await expect(runSessionChecks(dead, snapshot, { bundle: BUNDLE })).rejects.toThrow(/closed/);
  });
});
