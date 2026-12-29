import { describe, expect, it } from 'vitest';
import type { BrowserDriver } from '../core/driver.js';
import { lookSchema } from '../contract/result.js';
import type { BundleResult } from '../review/measure/result.js';
import { lookAt, readLook, readScreenLook } from './report.js';

const element = { selector: 'button.go', role: 'button', name: 'Save' };
const answer = (o: { styles?: object; images?: object; more?: boolean } = {}) => ({
  viewport: { width: 1280, height: 720 }, styles: { used: 3, capped: false, notReadable: [], problems: [], ...o.styles }, images: { examined: 2, unsure: 0, capped: false, problems: [], ...o.images }, more: o.more ?? false, ms: 12,
});
const outcomes = (r: { checks: Array<{ outcome: string; reason?: string }> }) => r.checks.map((c) => (c.reason === undefined ? c.outcome : `${c.outcome} (${c.reason})`));

describe('what a page answers the look check', () => {
  it('passes what it saw, and says what does not apply', () => {
    expect(outcomes(readLook(answer()))).toEqual(['passed', 'passed', 'passed', 'passed']);
    expect(outcomes(readLook(answer({ styles: { used: 0 }, images: { examined: 0 } })))).toEqual(['inapplicable', 'inapplicable', 'inapplicable', 'inapplicable']);
  });

  it('never passes a check that did not see everything', () => {
    const cut = readLook(answer({ styles: { capped: true }, images: { unsure: 1 } }));
    expect([cut.status, cut.reason, outcomes(cut)]).toEqual(['partly', 'cut_short', ['cantTell (cut_short)', 'cantTell (cut_short)', 'cantTell (images_not_ready)', 'cantTell (images_not_ready)']]);
    const far = readLook(answer({ styles: { notReadable: ['https://cdn.example.com/a.css?key=1'] } }));
    expect([far.status, far.reason, far.notReadable]).toEqual(['partly', 'sheets_not_readable', ['https://cdn.example.com/a.css']]);
  });

  it('keeps no secret, no unknown field and nothing that is not a problem', () => {
    const r = readLook(answer({ styles: { problems: [
      { check: 'hk:undefined-style', variable: '--line', properties: ['color'], rule: '.a', sheet: 'https://app.example.com/a.css?token=abc', element: { ...element, extra: 1 }, box: { x: 1, y: 2, w: 3, h: 4 }, count: 2, html: '<b>' },
      { check: 'hk:undefined-style', variable: 'line', properties: ['color'], element, count: 1 }, { check: 'nope', element }, 7,
    ] }, images: { problems: [{ check: 'hk:broken-image', address: 'data:image/png;base64,AAAA', element, count: 1 }] } }));
    expect(r.problems).toEqual([
      { check: 'hk:undefined-style', outcome: 'failed', key: 'hk:undefined-style --line', element, box: { x: 1, y: 2, w: 3, h: 4 }, count: 2, style: { variable: '--line', properties: ['color'], rule: '.a', sheet: 'https://app.example.com/a.css' } },
      { check: 'hk:broken-image', outcome: 'failed', key: 'hk:broken-image button.go', element, count: 1, image: {} },
    ]);
    expect(lookSchema.parse(r)).toEqual(r);
    expect(() => readLook({ problems: [] })).toThrow('unrecognized answer');
  });
});

describe('the checks of a new screen', () => {
  const ran = ['hk:reflow', 'hk:clipped-text'].map((check) => ({ check, examined: 5, count: 0, ms: 1 }));
  const result = (o: Partial<BundleResult>): BundleResult => ({
    version: 'v', url: '', title: '', lang: 'en', viewport: { w: 400, h: 800, dpr: 1, scrollX: 0, scrollY: 100 }, doc: { w: 400, h: 2000, nodes: 9 }, checks: [], coverage: ran, skipped: [], timedOut: [], errors: [],
    axe: { version: '4', status: 'ok', violations: [], incomplete: [], passedRules: 1, stages: [] }, layout: { atoms: [], controls: [], dividers: [], truncated: false }, vitals: null, busy: null,
    timings: { checksMs: 1, atomsMs: 0, axeMs: 1, totalMs: 2 }, truncated: false, bytes: 1, ua: '', ...o,
  });
  const node = (name: string, fgColor: string) => ({ target: ['p'], name, role: 'generic', box: { x: 0, y: 150, w: 50, h: 20 }, data: { fgColor, bgColor: '#ffffff', contrastRatio: 1.9, expectedContrastRatio: '4.5:1' } });
  const contrast = { id: 'color-contrast', impact: 'serious' as const, tags: [], help: '', nodeCount: 3 };

  it('counts one problem for each pair of colors, and places it on the picture', () => {
    const r = readScreenLook(result({ axe: { version: '4', status: 'ok', violations: [{ ...contrast, nodes: [node('a', '#bbbbbb'), node('b', '#bbbbbb'), node('c', '#cccccc')] }], incomplete: [], passedRules: 0, stages: [] } }));
    expect(r.problems).toMatchObject([{ key: 'axe:color-contrast #bbbbbb on #ffffff', count: 2, box: { x: 0, y: 50, w: 50, h: 20 }, contrast: { ratio: 1.9, needs: 4.5 } }, { key: 'axe:color-contrast #cccccc on #ffffff', count: 1 }]);
    expect(outcomes(r)).toEqual(['passed', 'passed', 'failed']);
  });

  it('can’t tell what axe-core calls incomplete, and does not pass what did not run', () => {
    const axe = (o: object) => result({ axe: { version: '4', status: 'ok', violations: [], incomplete: [], passedRules: 0, stages: [], ...o } });
    expect(outcomes(readScreenLook(axe({ incomplete: [{ ...contrast, nodes: [] }] })))[2]).toBe('cantTell (needs_a_person)');
    expect(outcomes(readScreenLook(axe({ status: 'timeout' })))[2]).toBe('untested (cut_short)');
    expect(outcomes(readScreenLook(axe({ status: 'skipped' })))[2]).toBe('untested (page_too_big)');
    expect(outcomes(readScreenLook(axe({})))[2]).toBe('inapplicable');
    expect(outcomes(readScreenLook(result({ coverage: [], axe: null })))).toEqual(['untested (no_answer)', 'untested (no_answer)', 'untested (no_answer)']);
    expect(outcomes(readScreenLook(result({ botCheck: { found: true, signal: 'x' } })))).toEqual(['untested (bot_check)', 'untested (bot_check)', 'untested (bot_check)']);
  });

  it('leaves cut-off text to a person, and text for a screen reader alone', () => {
    const clipped = (name: string, w: number) => ({ check: 'hk:clipped-text', outcome: 'signal' as const, name, box: { x: 0, y: 100, w, h: 20 }, summary: '' });
    const r = readScreenLook(result({ checks: [clipped('A long title', 80), clipped('Skip to content', 1)] }));
    expect(r.problems).toMatchObject([{ outcome: 'cantTell', text: 'A long title' }]);
    expect(outcomes(r)[1]).toBe('cantTell (needs_a_person)');
  });
});

describe('a look', () => {
  it('that got no answer says so, and never throws', async () => {
    const driver = { look: async () => { throw new Error('gone'); }, reviewBatch: async () => { throw new Error('gone'); } } as unknown as BrowserDriver;
    const { look } = await lookAt(driver, { newScreen: true });
    expect([look?.status, look?.reason, look?.checks.length]).toEqual(['not_checked', 'no_answer', 7]);
    expect(await lookAt({} as BrowserDriver)).toEqual({});
  });

  it('asks the checks of a screen only when the screen is new', async () => {
    let asked = 0;
    const driver = { look: async () => readLook(answer()), reviewBatch: async () => { asked += 1; return [{ ok: false, error: 'no' }]; } } as unknown as BrowserDriver;
    expect((await lookAt(driver)).look?.status).toBe('checked');
    expect(asked).toBe(0);
    expect((await lookAt(driver, { newScreen: true })).look).toMatchObject({ status: 'partly', reason: 'no_answer' });
    expect(asked).toBe(1);
  });
});
