import { describe, it, expect } from 'vitest';
import type { FixtureSpec } from '../core/driver.js';
import { engine, spyDriver, stepCtx } from './test-kit.js';

// A step that throws after the network watch began still ends the watch (the driver deletes its temporary record).
const spec: FixtureSpec = {
  start: 'a',
  states: [{ sig: 'a', url: 'http://fixture/a', elements: [{ ref: '@e1', role: 'button', name: 'Save' }] }, { sig: 'b', url: 'http://fixture/b', elements: [] }],
  transitions: [{ fromSig: 'a', eventKind: 'click', targetRef: '@e1', toSig: 'b' }],
};

describe('the watch of a step', () => {
  it('is ended once when the step completes, and once when a page read throws in the middle of it', async () => {
    const ok = spyDriver(spec);
    let began = 0;
    let ended = 0;
    const real = { begin: ok.driver.beginObservation.bind(ok.driver), end: ok.driver.endObservation.bind(ok.driver) };
    ok.driver.beginObservation = async () => { began++; return real.begin(); };
    ok.driver.endObservation = async () => { ended++; return real.end(); };
    await engine().execute({ event: { kind: 'click' }, targetName: 'Save' }, stepCtx(ok.driver));
    expect([began, ended]).toEqual([1, 1]);

    const bad = spyDriver(spec);
    began = 0;
    ended = 0;
    const r2 = { begin: bad.driver.beginObservation.bind(bad.driver), end: bad.driver.endObservation.bind(bad.driver) };
    bad.driver.beginObservation = async () => { began++; return r2.begin(); };
    bad.driver.endObservation = async () => { ended++; return r2.end(); };
    const snap = bad.driver.snapshot.bind(bad.driver);
    let reads = 0;
    bad.driver.snapshot = async () => { if (++reads >= 2) throw new Error('the browser went away'); return snap(); };
    await expect(engine().execute({ event: { kind: 'click' }, targetName: 'Save' }, stepCtx(bad.driver))).rejects.toThrow('the browser went away');
    expect([began, ended]).toEqual([1, 1]);
  });
});
