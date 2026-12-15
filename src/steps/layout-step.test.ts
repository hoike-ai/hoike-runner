import { describe, it, expect } from 'vitest';
import type { FixtureSpec, FixtureState } from '../core/driver.js';
import type { Check, JourneyStep } from '../control/types.js';
import { journeyStepSchema, mcpStepSchema, storySchema } from '../control/step-schema.js';
import { engine, spyDriver, stepCtx } from './test-kit.js';

// Layout and size checks run through the one step executor: one page call, the layout guard, the words.

const MAIN = [{ role: 'main' }];
const state: FixtureState = {
  sig: 'studies', url: 'http://fixture/studies',
  elements: [
    { ref: '@e1', role: 'button', name: 'New study', region: MAIN, box: { x: 20, y: 212, width: 80, height: 70 }, lines: 2 },
    { ref: '@e2', role: 'searchbox', name: 'Search studies', region: MAIN, box: { x: 20, y: 150, width: 300, height: 38 } },
    { ref: '@e3', role: 'button', name: 'Row menu', region: MAIN, box: { x: 300, y: 300, width: 32, height: 32 } },
  ],
};
const spec: FixtureSpec = { start: 'studies', states: [state], transitions: [] };

const waiting = (checks: Check[], extra: Partial<JourneyStep> = {}): JourneyStep => ({
  event: { kind: 'wait' }, wait: { for: { kind: 'element', targetName: 'New study', state: 'present' } }, checks, ...extra,
});
const run = async (step: JourneyStep, over: Parameters<typeof stepCtx>[1] = {}, s: FixtureSpec = spec) => {
  const d = spyDriver(s);
  let calls = 0;
  const orig = d.driver.layoutFacts!.bind(d.driver);
  d.driver.layoutFacts = async (t) => { calls++; return orig(t); };
  const outcome = await engine().execute(step, stepCtx(d.driver, over));
  return { outcome, layoutCalls: () => calls, driver: d.driver };
};
const above: Check = { kind: 'layout', a: { targetName: 'New study' }, b: { targetName: 'Search studies' }, relation: 'above', id: 'order' };
const tall: Check = { kind: 'size', target: { targetName: 'Row menu' }, minWidthPx: 44, minHeightPx: 44, id: 'tap' };
const oneLine: Check = { kind: 'size', target: { targetName: 'New study' }, maxLines: 1, id: 'oneline' };

describe('layout checks in a step', () => {
  it('fails with the numbers, and all of a step\'s checks cost ONE page call', async () => {
    const { outcome, layoutCalls } = await run(waiting([above, tall, oneLine]));
    expect(layoutCalls()).toBe(1);
    expect(outcome.status).toBe('fail');
    const byId = Object.fromEntries(outcome.checks.map((c) => [c.id, c]));
    expect(byId['step:order']).toMatchObject({ status: 'fail', kind: 'layout', actual: '"New study" is below "Search studies" (its top is 212 px, the bottom of "Search studies" is 188 px)' });
    expect(byId['step:tap']).toMatchObject({ status: 'fail', actual: '"Row menu" is 32 px wide (at least 44 px asked for); "Row menu" is 32 px high (at least 44 px asked for)' });
    expect(byId['step:oneline']).toMatchObject({ status: 'fail', actual: '"New study" wraps to 2 lines (at most 1 allowed)' });
    expect(outcome.reason).toContain('is below "Search studies"');
  });

  it('passes when the layout holds', async () => {
    const below: Check = { ...above, relation: 'below' };
    const { outcome } = await run(waiting([below]));
    expect(outcome.status).toBe('pass');
    expect(outcome.checks.find((c) => c.id === 'step:order')).toMatchObject({ status: 'pass', label: '"New study" is below "Search studies"' });
  });

  it('makes no page call when no check needs boxes', async () => {
    const { outcome, layoutCalls } = await run(waiting([{ ...above, relation: 'before' }]));
    expect(outcome.status).toBe('pass');
    expect(layoutCalls()).toBe(0);
  });

  it('a missing target fails target_not_found with the nearest name', async () => {
    const { outcome } = await run(waiting([{ ...above, a: { targetName: 'New Study' } }]));
    expect(outcome.status).toBe('fail');
    expect(outcome.checks.find((c) => c.id === 'step:order')?.actual).toMatch(/^target_not_found: .*did you mean "New study"/);
  });

  it('warn on the step reports the findings and passes; the journey setting does the same; step beats journey', async () => {
    const step = waiting([above, tall]);
    const warned = await run({ ...step, guards: { layout: 'warn' } });
    expect(warned.outcome.status).toBe('pass');
    expect(warned.outcome.checks.filter((c) => c.status === 'not-applicable' && c.warning === true).map((c) => c.id)).toEqual(['step:order', 'step:tap']);
    expect(warned.outcome.warnings?.[0]).toContain('is below "Search studies"');
    expect(warned.outcome.guardsSkipped).toEqual([{ id: 'guard:layout', mode: 'warn', source: 'step' }]); // once per step, not per check

    const journey = await run(step, { guards: { layout: 'warn' } });
    expect(journey.outcome.status).toBe('pass');
    expect(journey.outcome.guardsSkipped?.[0]).toEqual({ id: 'guard:layout', mode: 'warn', source: 'context' });

    const stepWins = await run({ ...step, guards: { layout: 'on' } }, { guards: { layout: 'warn' } });
    expect(stepWins.outcome.status).toBe('fail');
  });

  it('off does not look: no page call at all, and the check is not in the outcome', async () => {
    const { outcome, layoutCalls } = await run(waiting([above, tall]), { guards: { layout: 'off' } });
    expect(layoutCalls()).toBe(0);
    expect(outcome.status).toBe('pass');
    expect(outcome.checks.some((c) => c.id === 'step:order')).toBe(false);
    expect(outcome.guardsSkipped).toEqual([{ id: 'guard:layout', mode: 'off', source: 'context' }]);
    // and on the step itself
    const own = await run({ ...waiting([above]), guards: { layout: 'off' } });
    expect(own.layoutCalls()).toBe(0);
  });

  it('a browser that cannot measure is not a pass: not-applicable and a warning', async () => {
    const d = spyDriver(spec);
    (d.driver as { layoutFacts?: unknown }).layoutFacts = undefined;
    const outcome = await engine().execute(waiting([above]), stepCtx(d.driver));
    expect(outcome.status).toBe('pass');
    expect(outcome.checks.find((c) => c.id === 'step:order')).toMatchObject({ status: 'not-applicable', actual: 'this browser cannot measure the page' });
    expect(outcome.warnings?.[0]).toContain('was not checked: this browser cannot measure the page');
  });

  it('the checks are recorded as written, and a template in a target name is resolved for the run and restored for the record', async () => {
    const templated: Check = { kind: 'layout', a: { targetName: '{{fixture.group.name}} study' }, b: { targetName: 'Search studies' }, relation: 'before', id: 'order' };
    const named: FixtureSpec = { start: 'studies', states: [{ ...state, elements: [{ ...state.elements[0]!, name: 'Hoike QA study' }, ...state.elements.slice(1)] }], transitions: [] };
    const { outcome } = await run(waiting([templated, tall], { wait: { for: { kind: 'element', targetName: 'Search studies', state: 'present' } } }), { templates: { fixture: { 'group.name': 'Hoike QA' }, gen: { tag: 'hk1234', now: () => new Date('2026-11-25T00:00:00Z') } } }, named);
    expect(outcome.checks.find((c) => c.id === 'step:order')?.status).toBe('pass');
    expect(outcome.recordable.checks).toEqual([templated, tall]);
  });

  it('layout and size are refused in when and wait', async () => {
    const asWait: JourneyStep = { event: { kind: 'wait' }, wait: { for: above } };
    const { outcome } = await run(asWait);
    expect(outcome.status).toBe('fail');
    expect(outcome.reason).toContain('a layout condition can only be used in checks, not in wait');
    const asWhen: JourneyStep = { event: { kind: 'click' }, targetName: 'New study', when: { if: tall } };
    expect((await run(asWhen)).outcome.reason).toContain('a size condition can only be used in checks, not in when');
  });
});

describe('layout checks in the step schema', () => {
  const step = (check: unknown) => ({ event: { kind: 'click' }, targetName: 'x', checks: [check] });
  it('accepts both conditions with their fields', () => {
    expect(journeyStepSchema.safeParse(step({ ...above, tolerancePx: 4 })).success).toBe(true);
    expect(journeyStepSchema.safeParse(step(above)).success).toBe(true);
    expect(journeyStepSchema.safeParse(step({ kind: 'layout', a: { targetName: 'A' }, b: { targetName: 'B', locator: { role: 'link' } }, relation: 'adjacent', between: ['heading', 'interactive'], maxGapPx: 16 })).success).toBe(true);
    expect(journeyStepSchema.safeParse(step(tall)).success).toBe(true);
  });
  it('refuses what cannot be checked, with a reason', () => {
    const bad = (c: unknown): string => {
      const r = journeyStepSchema.safeParse(step(c));
      return r.success ? 'accepted' : JSON.stringify(r.error.issues);
    };
    expect(bad({ kind: 'layout', a: { targetName: 'A' }, b: { targetName: 'B' }, relation: 'beside' })).not.toBe('accepted');
    expect(bad({ kind: 'layout', a: { targetName: 'A' }, relation: 'above' })).not.toBe('accepted');
    expect(bad({ kind: 'layout', a: { targetName: 'A' }, b: { targetName: 'B' }, relation: 'above', between: ['heading'] })).toContain('between only goes with the adjacent relation');
    expect(bad({ kind: 'layout', a: { targetName: 'A' }, b: { targetName: 'B' }, relation: 'before', maxGapPx: 4 })).toContain('maxGapPx');
    expect(bad({ kind: 'layout', a: { targetName: 'A' }, b: { targetName: 'B' }, relation: 'above', tolerancePx: -1 })).not.toBe('accepted');
    expect(bad({ kind: 'layout', a: { targetName: 'A' }, b: { targetName: 'B' }, relation: 'above', colour: 'red' })).not.toBe('accepted');
    expect(bad({ kind: 'layout', a: { targetName: 'A' }, b: { targetName: 'B' }, relation: 'adjacent', tolerancePx: 3 })).toContain('tolerancePx');
    expect(bad({ kind: 'layout', a: { targetName: 'A' }, b: { targetName: 'B' }, relation: 'adjacent', between: ['heading', 'heading'] })).toContain('between lists a kind twice');
    expect(bad({ kind: 'size', target: { targetName: 'A' } })).toContain('a size condition needs minWidthPx, minHeightPx or maxLines');
    expect(bad({ kind: 'size', target: { targetName: 'A' }, maxLines: 0 })).not.toBe('accepted');
    expect(bad({ kind: 'size', target: { targetName: '' }, minWidthPx: 44 })).not.toBe('accepted');
  });
  it('update_journey and the per-step edits take them (the MCP step schema is the same)', () => {
    const r = mcpStepSchema.safeParse(step(above));
    expect(r.success).toBe(true);
    expect(mcpStepSchema.safeParse(step({ kind: 'size', target: { targetName: 'A' } })).success).toBe(false);
  });
  it('a story and an intent refuse layout and size, which have no step to measure for', () => {
    const doneWhen = (c: unknown) => storySchema.safeParse({ narrative: 'x', doneWhen: [c] });
    expect(doneWhen({ kind: 'text', contains: 'Saved' }).success).toBe(true);
    const r = doneWhen(above);
    expect(r.success).toBe(false);
    expect(JSON.stringify(r)).toContain('a layout condition can only be used in a step');
    expect(doneWhen({ kind: 'any', of: [tall] }).success).toBe(false);
  });
  it('the layout guard name is accepted in guards', () => {
    expect(journeyStepSchema.safeParse({ event: { kind: 'click' }, targetName: 'x', guards: { layout: 'warn' } }).success).toBe(true);
  });
});
