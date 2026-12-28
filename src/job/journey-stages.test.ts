import { describe, expect, it } from 'vitest';
import { acceptEvent, eventKey, type JobEvent } from '../contract/index.js';
import { STEP_STAGES, type JourneyStep } from '../control/types.js';
import { FixtureDriver, type FixtureSpec } from '../core/driver.js';
import { engine } from '../steps/test-kit.js';
import { runJourneyJob, type JourneyJob } from './journey.js';

// While a journey's step runs, the runner says each stage it reaches, before the step's own event.

const SITE = 'https://books.test';
const next = [{ ref: '@e1', role: 'button', name: 'Next' }];
const spec: FixtureSpec = {
  start: 'home',
  states: [{ sig: 'home', url: `${SITE}/`, elements: next }, { sig: 'groups', url: `${SITE}/groups/7`, elements: next }],
  transitions: [{ fromSig: 'home', eventKind: 'click', targetRef: '@e1', toSig: 'groups' }, { fromSig: 'groups', eventKind: 'click', targetRef: '@e1', toSig: 'home' }],
};
const map = { revisionId: 'map_1', entries: [{ screenId: 'scr_home', app: 'web', path: '/' }, { screenId: 'scr_groups', app: 'web', path: '/groups/:id' }] };
const click: JourneyStep = { event: { kind: 'click' }, targetName: 'Next' };
const never = { kind: 'text' as const, contains: 'Never there' };
const ALL = [...STEP_STAGES];

const said = (e: JobEvent): string => (e.type === 'stage' ? `${String(e.step)} ${e.stage}` : e.type === 'step' ? `${String(e.step)} ${e.status}` : e.type);

async function run(steps: JourneyStep[], over: Partial<JourneyJob> = {}, work: Partial<JourneyJob['work']> = {}, send?: (e: JobEvent) => Promise<void>) {
  const events: JobEvent[] = [];
  const finished = await runJourneyJob({
    jobId: 'job1', capture: 'light', target: { product: { id: 'p' }, baseUrls: { web: SITE } }, safety: { writes: 'none' }, map, ...over,
    work: { journeyId: 'j', role: 'member', steps, window: {}, templates: { tag: 'hk000001' }, checks: [], ...work },
  }, { driver: new FixtureDriver(spec), engine: engine(), runner: { version: '1', where: 'in_process' }, emit: send ?? (async (e) => { events.push(e); }) });
  return { finished, events, stages: (step: number) => events.flatMap((e) => (e.type === 'stage' && e.step === step ? [e.stage] : [])) };
}

describe('the stages of a step', () => {
  it('come in order, before the step\'s own event, and the contract takes each', async () => {
    const r = await run([click, click], {}, { expects: [{ step: 0, screenId: 'scr_groups' }] });
    expect(r.events.map(said)).toEqual(['started', ...ALL.map((s) => `0 ${s}`), '0 pass', ...ALL.map((s) => `1 ${s}`), '1 pass', 'finished']);
    for (const e of r.events.filter((x) => x.type === 'stage')) expect(acceptEvent(e)).toEqual({ ok: true, event: e });
    expect(new Set(r.events.map(eventKey)).size).toBe(r.events.length);
  });

  it('stop where the step does: no target, a wait that runs out', async () => {
    expect((await run([{ ...click, targetName: 'Gone', guards: { actionTimeoutMs: 1 } }])).stages(0)).toEqual(['page_ready']);
    expect((await run([{ ...click, wait: { for: never, timeoutMs: 1 } }])).stages(0)).toEqual(['page_ready', 'target_found', 'action_done']);
    expect((await run([{ ...click, when: { if: never } }])).stages(0)).toEqual(['page_ready']);
  });

  it('the last is the screen it expects; a step that expects none has its checks', async () => {
    const failing = { ...click, checks: [{ ...never, id: 'k' }] };
    const expects = (screenId: string, adHoc?: true) => ({ expects: [{ step: 0, screenId, ...(adHoc ? { adHoc } : {}) }] });
    expect((await run([click], {}, expects('scr_home'))).stages(0)).toEqual(ALL.slice(0, 4));
    expect((await run([failing], {}, expects('scr_groups'))).stages(0)).toEqual(ALL);
    expect((await run([failing])).stages(0)).toEqual(ALL.slice(0, 4));
    expect((await run([failing], {}, expects('scr_dialog', true))).stages(0)).toEqual(ALL.slice(0, 4));
  });

  it('are not said of a step that is only replayed, or in a compare capture', async () => {
    const later = await run([click, click], {}, { window: { from: 1 } });
    expect([later.stages(0), later.stages(1)]).toEqual([[], ALL]);
    expect((await run([click], { capture: 'compare' })).stages(0)).toEqual([]);
  });

  it('hold up no step: one that is slow to send lets the rest go, and one that can\'t be sent ends nothing', async () => {
    const sent: string[] = [];
    const began = Date.now();
    const slow = await run([click, click, click], {}, {}, async (e) => {
      if (e.type === 'stage') await new Promise((r) => setTimeout(r, 1000));
      sent.push(said(e));
    });
    // Three steps, each with a stage that takes a second to send.
    expect(Date.now() - began).toBeLessThan(500);
    expect(slow.finished.status).toBe('passed');
    expect(sent).toEqual(['started', '0 pass', '1 pass', '2 pass', 'finished']);
    const refused = await run([click], {}, {}, async (e) => { if (e.type === 'stage') throw new Error('no'); });
    expect(refused.finished.status).toBe('passed');
  });
});
