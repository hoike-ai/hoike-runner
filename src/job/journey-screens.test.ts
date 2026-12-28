import { describe, expect, it } from 'vitest';
import type { FinishedEvent, JobEvent, StepEvent } from '../contract/result.js';
import type { JourneyStep } from '../control/types.js';
import { FixtureDriver, type FixtureSpec } from '../core/driver.js';
import { engine } from '../steps/test-kit.js';
import { runJourneyJob, type JourneyJob } from './journey.js';

// Which screen a journey's step lands on: the runner places its address with the job's map, and stops before the next step when it is not the one the step expects.

const SITE = 'https://books.test';
const next = [{ ref: '@e1', role: 'button', name: 'Next' }];
const spec: FixtureSpec = {
  start: 'home',
  states: [
    { sig: 'home', url: `${SITE}/`, elements: next },
    { sig: 'groups', url: `${SITE}/groups/7?tab=members`, elements: next },
    { sig: 'dialog', url: `${SITE}/groups/7?tab=members`, elements: [...next, { ref: '@e2', role: 'heading', name: 'Add a member' }] },
    { sig: 'lost', url: `${SITE}/nowhere`, elements: next },
  ],
  transitions: [{ fromSig: 'home', eventKind: 'click', targetRef: '@e1', toSig: 'groups' }, { fromSig: 'groups', eventKind: 'click', targetRef: '@e1', toSig: 'dialog' }, { fromSig: 'dialog', eventKind: 'click', targetRef: '@e1', toSig: 'lost' }],
};
const map = { revisionId: 'map_1', entries: [{ screenId: 'scr_home', app: 'web', path: '/' }, { screenId: 'scr_groups', app: 'web', path: '/groups/:id' }] };
const click: JourneyStep = { event: { kind: 'click' }, targetName: 'Next' };
const steps = [{ ...click, id: 'a' }, { ...click, id: 'b' }, { ...click, id: 'c' }];

async function run(work: Partial<JourneyJob['work']>, over: Partial<JourneyJob> = {}) {
  const events: JobEvent[] = [];
  const driver = new FixtureDriver(spec);
  let clicks = 0;
  const dispatch = driver.dispatch.bind(driver);
  driver.dispatch = async (e) => { clicks++; return dispatch(e); };
  const finished: FinishedEvent = await runJourneyJob({
    jobId: 'job1', capture: 'full', target: { product: { id: 'p' }, baseUrls: { web: SITE } }, safety: { writes: 'none' }, map, ...over,
    work: { journeyId: 'j', role: 'member', steps, window: {}, templates: { tag: 'hk000001' }, checks: [], ...work },
  }, { driver, engine: engine(), runner: { version: '1', where: 'in_process' }, screenChecks: true, emit: async (e) => { events.push(e); } });
  return { finished, clicks, steps: events.filter((e): e is StepEvent => e.type === 'step') };
}

describe('the screen a step lands on', () => {
  it('goes on while each step lands on the screen it expects', async () => {
    const r = await run({ expects: [{ step: 0, screenId: 'scr_groups' }, { step: 1, screenId: 'scr_groups' }] });
    expect(r.finished).toMatchObject({ status: 'passed' });
    expect(r.steps.map((s) => s.status)).toEqual(['pass', 'pass', 'pass']);
  });

  it('stops before the next step on another screen, and says both by name', async () => {
    const r = await run({ expects: [{ step: 0, screenId: 'scr_home' }], checks: [{ screenId: 'scr_home', name: 'Home' }, { screenId: 'scr_groups', name: 'Group' }] });
    expect(r.clicks).toBe(1);
    expect(r.steps).toHaveLength(1);
    expect(r.steps[0]).toMatchObject({ status: 'fail', diffs: [{ kind: 'ui-mismatch', expected: 'Home', actual: 'Group', message: 'expected the screen “Home”, landed on “Group”' }] });
    expect(r.finished).toMatchObject({ status: 'failed', summary: { steps: 3, failed: true, failedSteps: [0] } });
  });

  it('stops where the address is on no screen of the map, and says the address', async () => {
    const r = await run({ expects: [{ step: 2, screenId: 'scr_home' }] });
    expect(r.steps.at(-1)).toMatchObject({ step: 2, status: 'fail', diffs: [{ actual: `${SITE}/nowhere`, message: `expected the screen scr_home, landed on ${SITE}/nowhere, which is on no screen of the map` }] });
  });

  it('stops too when the step failed for another reason as well, and when a step before the window lands elsewhere', async () => {
    const failing: JourneyStep = { ...steps[0]!, checks: [{ kind: 'text', id: 'k', contains: 'Never there' }] };
    expect((await run({ steps: [failing, steps[1]!], expects: [{ step: 0, screenId: 'scr_home' }] })).steps).toHaveLength(1);
    // On the right screen a failed check stops nothing, as before.
    expect((await run({ steps: [failing, steps[1]!], expects: [{ step: 0, screenId: 'scr_groups' }] })).steps.map((s) => s.status)).toEqual(['fail', 'pass']);
    const replayed = await run({ window: { from: 1 }, expects: [{ step: 0, screenId: 'scr_home' }] });
    expect(replayed).toMatchObject({ clicks: 1, steps: [], finished: { status: 'error', summary: { replayFailedAt: 0, reason: expect.stringContaining('scr_home') } } });
  });

  it('a step that lands on its screen passes', async () => {
    const r = await run({ steps: [steps[0]!], expects: [{ step: 0, screenId: 'scr_groups' }] });
    expect(r.steps[0]).toMatchObject({ status: 'pass', diffs: [] });
  });

  it('asks the map nothing of a screen with no address: the step\'s own checks decide', async () => {
    const adHoc = { step: 1, screenId: 'scr_dialog', adHoc: true as const };
    const shown = (name: string): JourneyStep[] => [steps[0]!, { ...steps[1]!, checks: [{ kind: 'element', id: 'k', targetName: name, state: 'present' }] }, steps[2]!];
    expect((await run({ steps: shown('Add a member'), expects: [adHoc] })).steps[1]).toMatchObject({ status: 'pass', diffs: [] });
    const missing = await run({ steps: shown('Remove a member'), expects: [adHoc] });
    expect(missing.steps[1]).toMatchObject({ status: 'fail', diffs: [] });
    // The dialog is not there, so the next step has nothing to act in.
    expect(missing.steps).toHaveLength(2);
  });

  it('a compare capture judges no screen', async () => {
    const r = await run({ expects: [{ step: 0, screenId: 'scr_home' }] }, { capture: 'compare' });
    expect(r.steps).toHaveLength(3);
    expect(r.finished).toMatchObject({ status: 'passed' });
  });

  it('checks a screen by its id, the one with no address too', async () => {
    const checks = [{ screenId: 'scr_groups', formHasControls: ['textbox'] }];
    const r = await run({ checks });
    expect(r.steps[0]!.screenChecks.find((c) => c.checkId === 'ui/form-has-controls')).toMatchObject({ status: 'fail' });
    expect(r.steps[2]!.screenChecks.find((c) => c.checkId === 'ui/form-has-controls')).toMatchObject({ status: 'pass', note: 'not configured' });
    const dialog = await run({
      steps: [steps[0]!, { ...steps[1]!, checks: [{ kind: 'element', id: 'k', targetName: 'Add a member', state: 'present' }] }],
      expects: [{ step: 1, screenId: 'scr_dialog', adHoc: true }], checks: [{ screenId: 'scr_dialog', formHasControls: ['textbox'] }],
    });
    expect(dialog.steps[1]!.screenChecks.find((c) => c.checkId === 'ui/form-has-controls')).toMatchObject({ status: 'fail' });
  });

  it('reports the page of each step as a visit, and none for a step that was skipped', async () => {
    const r = await run({ steps: [steps[0]!, { ...steps[1]!, when: { if: { kind: 'text', contains: 'Never there' } } }] });
    expect(r.steps[0]!.visits).toEqual([{ at: expect.any(Number), address: `${SITE}/groups/7?tab=members`, sig: 'groups', elements: [{ role: 'button', name: 'Next' }], links: [] }]);
    expect(r.steps[1]).toMatchObject({ status: 'skipped' });
    expect(r.steps[1]!.visits).toBeUndefined();
  });
});
