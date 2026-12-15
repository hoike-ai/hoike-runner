import { describe, it, expect } from 'vitest';
import type { FixtureSpec, FixtureState, FixtureTransition } from '../core/driver.js';
import type { JourneyStep } from '../control/types.js';
import { canonName, sameName } from '../control/near.js';
import { pickNamedElement } from '../screens/step-resolver.js';
import { engine, spyDriver, stepCtx } from './test-kit.js';

// Names that differ only in how the page writes them (item 8a, from a real authoring session): the composer's accessible name ends with three ASCII dots
// ("...it...") while the page shows a single ellipsis character. A name now matches the element whatever the ellipsis, the quotes, the dashes or the spaces
// are written as, the recorded step carries the page's own name, and a name that is only NEARLY right fails in a moment with "did you mean", not after the
// long wait for an element that is never going to appear.

const MAIN = [{ role: 'main' }];
const st = (sig: string, over: Partial<FixtureState> = {}): FixtureState => ({ sig, url: `http://fixture/${sig}`, elements: [], ...over });
const tr = (fromSig: string, eventKind: FixtureTransition['eventKind'], toSig: string, targetRef?: string): FixtureTransition => ({ fromSig, eventKind, toSig, ...(targetRef ? { targetRef } : {}) });
const spec = (states: FixtureState[], transitions: FixtureTransition[] = []): FixtureSpec => ({ start: states[0]!.sig, states, transitions });
const POINTS: Array<[string, string]> = [
  ['Ask about a passage, a word, or how to read it...', 'Ask about a passage, a word, or how to read it…'],
  ["Don't save", 'Don’t save'],
  ['"Quoted" title', '“Quoted” title'],
  ['Plan - step', 'Plan – step'],
  ['Plan - step', 'Plan — step'],
  ['Next step', 'Next step'],
  ['Next step', '  Next   step '],
];

describe('names are compared by how they read, not how the page spells punctuation (item 8a)', () => {
  it('canonName turns an ellipsis, curly quotes, dashes and any run of spaces into one plain form', () => {
    for (const [a, b] of POINTS) {
      expect(canonName(a), `${a} / ${b}`).toBe(canonName(b));
      expect(sameName(a, b)).toBe(true);
      expect(sameName(b, a)).toBe(true);
    }
    // Only that: case, letters and words still make a different name.
    expect(sameName('Send', 'send')).toBe(false);
    expect(sameName('Send', 'Send it')).toBe(false);
    expect(sameName('Plan with Echo', 'Plan with Echo →')).toBe(false); // an arrow is not punctuation of this kind: it stays a near miss
    expect(sameName('', '')).toBe(true);
  });

  it('pickNamedElement finds the element whichever way the name was typed, and still fails for another name', () => {
    for (const [pageName, typed] of POINTS) {
      const snap = { url: 'http://fixture/a', sig: 'a', elements: [{ ref: '@e1', role: 'textbox', name: pageName, region: MAIN }] };
      const r = pickNamedElement(typed, undefined, snap);
      expect(r.ok, typed).toBe(true);
      if (r.ok) expect(r.el.name).toBe(pageName); // the element keeps the page's own name
    }
    const snap = { url: 'http://fixture/a', sig: 'a', elements: [{ ref: '@e1', role: 'button', name: 'Save', region: MAIN }] };
    expect(pickNamedElement('Cancel', undefined, snap).ok).toBe(false);
  });

  it('a step typed with the ellipsis character fills the textbox named with three dots, and is RECORDED with the page\'s own name', async () => {
    const page = 'Ask about a passage, a word, or how to read it...';
    const s = spec([st('a', { elements: [{ ref: '@e1', role: 'textbox', name: page, region: MAIN }] }), st('b', { elements: [{ ref: '@e1', role: 'textbox', name: page, region: MAIN, value: 'hello' }] })], [tr('a', 'fill', 'b', '@e1')]);
    const d = spyDriver(s);
    const typed: JourneyStep = { event: { kind: 'fill', payload: 'hello' }, targetName: 'Ask about a passage, a word, or how to read it…' };
    const o = await engine().execute(typed, stepCtx(d.driver));
    expect(o.status).toBe('pass');
    expect(d.dispatched).toEqual([{ kind: 'fill', payload: 'hello', target: { ref: '@e1' } }]);
    expect((o.recordable as JourneyStep).targetName).toBe(page); // canonical: what the page calls it, so a replay is exact
  });
});

describe('a name that is only nearly right fails in a moment, with the suggestion (item 8a)', () => {
  /** A clock that only moves when something sleeps. */
  function fakeClock() {
    let t = 1_000_000;
    let slept = 0;
    return { now: () => t, sleep: async (ms: number) => { t += ms; slept += ms; }, slept: () => slept };
  }
  const page = spec([st('a', { elements: [{ ref: '@e1', role: 'button', name: 'Plan with Echo →', region: MAIN }, { ref: '@e2', role: 'link', name: 'Back', region: MAIN }] })]);

  it('waits the short grace, not the step\'s long wait, and names the near element', async () => {
    const clock = fakeClock();
    const d = spyDriver(page);
    const step: JourneyStep = { event: { kind: 'click' }, targetName: 'Plan with Echo', guards: { actionTimeoutMs: 90_000 } };
    const o = await engine({ now: clock.now, sleep: clock.sleep, pollMs: 250 }).execute(step, stepCtx(d.driver, { deadline: clock.now() + 300_000 }));
    expect(o.status).toBe('fail');
    expect(o.reason).toContain('did you mean "Plan with Echo →"');
    expect(clock.slept()).toBeLessThanOrEqual(2_000); // not 90 000
    expect(d.dispatched).toEqual([]);
  });

  it('a name with nothing near it still waits the whole time, because the element may yet appear', async () => {
    const clock = fakeClock();
    const d = spyDriver(page);
    const step: JourneyStep = { event: { kind: 'click' }, targetName: 'Checkout', guards: { actionTimeoutMs: 20_000 } };
    const o = await engine({ now: clock.now, sleep: clock.sleep, pollMs: 250 }).execute(step, stepCtx(d.driver, { deadline: clock.now() + 300_000 }));
    expect(o.status).toBe('fail');
    expect(clock.slept()).toBeGreaterThanOrEqual(20_000);
    expect(o.reason).not.toContain('did you mean');
  });

  it('a name that only appears INSIDE another name keeps the whole wait: "Save" beside "Saved", "Send" beside "Sending to the group"', async () => {
    for (const [target, onPage] of [['Save', 'Saved'], ['Send', 'Sending to the group'], ['Next', 'Next steps for your group']] as const) {
      const clock = fakeClock();
      const here = spec([st('a', { elements: [{ ref: '@e1', role: 'heading', name: onPage, region: MAIN }] })]);
      const d = spyDriver(here);
      const o = await engine({ now: clock.now, sleep: clock.sleep, pollMs: 250 }).execute({ event: { kind: 'click' }, targetName: target, guards: { actionTimeoutMs: 20_000 } }, stepCtx(d.driver, { deadline: clock.now() + 300_000 }));
      expect(o.status, target).toBe('fail');
      expect(clock.slept(), target).toBeGreaterThanOrEqual(20_000); // the button may be slow to render; only a name that reads the same is a near miss
      expect(o.reason, target).toContain(`did you mean "${onPage}"`); // the failure still helps, after the wait
    }
  });

  it('a name that reads the same but for case, punctuation or an arrow is still a fast near miss', async () => {
    for (const [target, onPage] of [['plan with echo', 'Plan with Echo →'], ['Plan  with Echo!', 'Plan with Echo']] as const) {
      const clock = fakeClock();
      const here = spec([st('a', { elements: [{ ref: '@e1', role: 'button', name: onPage, region: MAIN }] })]);
      const d = spyDriver(here);
      const o = await engine({ now: clock.now, sleep: clock.sleep, pollMs: 250 }).execute({ event: { kind: 'click' }, targetName: target, guards: { actionTimeoutMs: 90_000 } }, stepCtx(d.driver, { deadline: clock.now() + 300_000 }));
      expect(o.status, target).toBe('fail');
      expect(clock.slept(), target).toBeLessThanOrEqual(2_000);
    }
  });

  it('a near name that is an element still loading is not a failure: the exact name appearing within the grace is found', async () => {
    const clock = fakeClock();
    const s = spec([st('a', { elements: [{ ref: '@e1', role: 'button', name: 'Sending', region: MAIN }] }), st('b', { elements: [{ ref: '@e2', role: 'button', name: 'Send', region: MAIN }] }), st('c', { text: [{ text: 'Sent', region: MAIN }] })], [tr('b', 'click', 'c', '@e2')]);
    const d = spyDriver(s);
    const real = d.driver.snapshot.bind(d.driver);
    let reads = 0;
    d.driver.snapshot = async () => { reads++; if (reads === 3) await d.driver.open('http://fixture/b'); return real(); };
    const o = await engine({ now: clock.now, sleep: clock.sleep, pollMs: 250 }).execute({ event: { kind: 'click' }, targetName: 'Send' }, stepCtx(d.driver, { deadline: clock.now() + 60_000 }));
    expect(o.status).toBe('pass');
  });
});
