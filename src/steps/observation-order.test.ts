import { describe, it, expect } from 'vitest';
import { FixtureDriver, type FixtureSpec } from '../core/driver.js';
import type { JourneyStep } from '../control/types.js';
import { engine, stepCtx } from './test-kit.js';

// A real driver reads the page in the same browser command that starts the observation, so the executor starts
// watching BEFORE it reads the page when the step is sure to run, and only once a `when` condition holds otherwise. Every start has an end.

const spec: FixtureSpec = {
  start: 'a',
  states: [
    { sig: 'a', url: 'http://fixture/a', elements: [{ ref: '@e1', role: 'button', name: 'Go' }], text: [{ text: 'Hello', region: [] }] },
    { sig: 'b', url: 'http://fixture/b', elements: [{ ref: '@e1', role: 'button', name: 'Back' }], text: [{ text: 'There', region: [] }] },
  ],
  transitions: [{ fromSig: 'a', eventKind: 'click', targetRef: '@e1', toSig: 'b' }],
};

function logged() {
  const log: string[] = [];
  const d = new FixtureDriver(spec);
  const snapshot = d.snapshot.bind(d);
  const begin = d.beginObservation.bind(d);
  const end = d.endObservation.bind(d);
  d.snapshot = async () => { log.push('snapshot'); return snapshot(); };
  d.beginObservation = async () => { log.push('begin'); return begin(); };
  d.endObservation = async () => { log.push('end'); return end(); };
  return { d, log };
}
const run = async (step: JourneyStep) => {
  const { d, log } = logged();
  const outcome = await engine().execute(step, stepCtx(d));
  return { outcome, log };
};

describe('when the step starts watching', () => {
  it('a plain step watches first, then reads the page', async () => {
    const { outcome, log } = await run({ event: { kind: 'click' }, targetName: 'Go' });
    expect(outcome.status).toBe('pass');
    expect(log.slice(0, 2)).toEqual(['begin', 'snapshot']);
    expect(log.filter((x) => x === 'begin')).toHaveLength(1);
    expect(log.at(-1)).toBe('end');
  });

  it('a `when` step reads the page, and watches only once its condition holds', async () => {
    const { outcome, log } = await run({ event: { kind: 'click' }, targetName: 'Go', when: { if: { kind: 'text', contains: 'Hello' } } });
    expect(outcome.status).toBe('pass');
    expect(log.slice(0, 2)).toEqual(['snapshot', 'begin']);
  });

  it('a skipped `when` step never starts watching', async () => {
    const { outcome, log } = await run({ event: { kind: 'click' }, targetName: 'Go', when: { if: { kind: 'text', contains: 'Nowhere' } } });
    expect(outcome.status).toBe('skipped');
    expect(log).not.toContain('begin');
  });

  it('a step that is not valid, or whose token cannot be resolved, never starts watching', async () => {
    expect((await run({ event: { kind: 'wait' } })).log).not.toContain('begin'); // a wait step without a wait
    const token = await run({ event: { kind: 'fill', payload: '{{fixture.nope.id}}' }, targetName: 'Go' });
    expect(token.outcome.status).toBe('fail');
    expect(token.log).not.toContain('begin');
  });

  it('a step whose target is not on the page still ends what it started', async () => {
    const { outcome, log } = await run({ event: { kind: 'click' }, targetName: 'Missing', guards: { actionTimeoutMs: 0 } });
    expect(outcome.status).toBe('fail');
    expect(log.filter((x) => x === 'begin')).toHaveLength(1);
    expect(log.filter((x) => x === 'end')).toHaveLength(1);
  });
});
