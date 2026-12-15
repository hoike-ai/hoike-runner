import { describe, it, expect } from 'vitest';
import type { FixtureSpec, FixtureState, FixtureTransition } from '../core/driver.js';
import { journeyStepSchema, guardSettingsSchema } from '../control/step-schema.js';
import type { JourneyStep } from '../control/types.js';
import { engine, spyDriver, stepCtx } from './test-kit.js';
import { stepBudgetMs } from './execute-step.js';

// Actionability auto-wait (the first live staging acceptance run): before a step acts on a target, it waits until the target
// resolves (the unique-target rules) and is enabled. The replay acts at machine speed, so a button Echo's welcome message
// swaps for "Stop" for a few seconds is a wait, not a failure. Sessions and runs share the one executor, so they share this.

const MAIN = [{ role: 'main' }];
const st = (sig: string, over: Partial<FixtureState> = {}): FixtureState => ({ sig, url: `http://fixture/${sig}`, elements: [], ...over });
const tr = (fromSig: string, eventKind: FixtureTransition['eventKind'], toSig: string, targetRef?: string): FixtureTransition => ({ fromSig, eventKind, toSig, ...(targetRef ? { targetRef } : {}) });
const spec = (states: FixtureState[], transitions: FixtureTransition[] = []): FixtureSpec => ({ start: states[0]!.sig, states, transitions });
const click = (targetName: string, extra: Partial<JourneyStep> = {}): JourneyStep => ({ event: { kind: 'click' }, targetName, ...extra });

/** A clock that only moves when something sleeps, so a 10 s wait costs no wall time. */
function fakeClock(): { now: () => number; sleep: (ms: number) => Promise<void>; slept: () => number } {
  let t = 1_000_000;
  let slept = 0;
  return { now: () => t, sleep: async (ms) => { t += ms; slept += ms; }, slept: () => slept };
}

const BUSY = st('busy', { elements: [{ ref: '@e1', role: 'button', name: 'Stop', region: MAIN }, { ref: '@e9', role: 'link', name: 'Back', region: MAIN }] });
const READY = st('ready', { elements: [{ ref: '@e2', role: 'button', name: 'Send', region: MAIN }] });
const SENT = st('sent', { elements: [], text: [{ text: 'Sent', region: MAIN }] });
const welcome = spec([BUSY, READY, SENT], [tr('ready', 'click', 'sent', '@e2')]);

/**
 * A driver whose page is in `first` until it has been read `after` times, then in `then`: the page settles while the step waits.
 * (FixtureDriver moves between states only on actions, so this stands in for time passing in the app.)
 */
function drifting(s: FixtureSpec, then: string, after: number) {
  const d = spyDriver(s);
  const real = d.driver.snapshot.bind(d.driver);
  let reads = 0;
  d.driver.snapshot = async () => {
    reads++;
    if (reads === after) await d.driver.open(`http://fixture/${then}`);
    return real();
  };
  return { ...d, reads: () => reads };
}

describe('auto-wait: a target that is not there yet', () => {
  it('waits for it to appear, then acts, and says how long it waited', async () => {
    const clock = fakeClock();
    const d = drifting(welcome, 'ready', 4);
    const o = await engine({ now: clock.now, sleep: clock.sleep, pollMs: 250 }).execute(click('Send'), stepCtx(d.driver, { deadline: clock.now() + 60_000 }));
    expect(o.status).toBe('pass');
    expect(d.dispatched).toEqual([{ kind: 'click', target: { ref: '@e2' } }]);
    expect(clock.slept()).toBeGreaterThan(0);
    expect(o.timing.readyMs).toBeGreaterThanOrEqual(250);
    expect(o.checks.map((c) => c.id)).not.toContain('guard:no-change'); // the page changed because the click did something
  });

  it('a target that is already there costs no wait at all', async () => {
    const clock = fakeClock();
    const d = spyDriver(welcome);
    await d.driver.open('http://fixture/ready');
    const o = await engine({ now: clock.now, sleep: clock.sleep }).execute(click('Send'), stepCtx(d.driver, { deadline: clock.now() + 60_000 }));
    expect(o.status).toBe('pass');
    expect(clock.slept()).toBe(0);
    expect(o.timing.readyMs ?? 0).toBe(0);
  });

  it('on timeout it fails without acting, and names what the page showed instead', async () => {
    const clock = fakeClock();
    const d = spyDriver(welcome); // stays on `busy`: "Stop" is there, "Send" never comes
    const o = await engine({ now: clock.now, sleep: clock.sleep, pollMs: 250 }).execute(click('Send'), stepCtx(d.driver, { deadline: clock.now() + 60_000 }));
    expect(o.status).toBe('fail');
    expect(d.dispatched).toEqual([]);
    expect(o.reason).toContain('"Send"');
    expect(o.reason).toMatch(/not (on the page|found)/);
    expect(o.reason).toContain('button "Stop" in main');
    expect(o.reason).toMatch(/10 s|10000 ms/);
    expect(clock.slept()).toBeGreaterThanOrEqual(10_000 - 250);
    expect(clock.slept()).toBeLessThanOrEqual(10_000);
  });

  it('keeps the unique-target explanation (near names) when it gives up', async () => {
    const clock = fakeClock();
    const d = spyDriver(spec([st('a', { elements: [{ ref: '@e1', role: 'button', name: 'Plan with Echo →', region: MAIN }] })]));
    const o = await engine({ now: clock.now, sleep: clock.sleep }).execute(click('Plan with Echo'), stepCtx(d.driver, { deadline: clock.now() + 60_000 }));
    expect(o.status).toBe('fail');
    expect(o.reason).toContain('did you mean "Plan with Echo →"');
  });
});

describe('auto-wait: a target that is disabled', () => {
  const off = st('off', { elements: [{ ref: '@e2', role: 'button', name: 'Send', region: MAIN, states: ['disabled'] }] });
  const on = st('on', { elements: [{ ref: '@e2', role: 'button', name: 'Send', region: MAIN }] });
  const s = spec([off, on, SENT], [tr('on', 'click', 'sent', '@e2')]);

  it('waits until it is enabled', async () => {
    const clock = fakeClock();
    const d = drifting(s, 'on', 3);
    const o = await engine({ now: clock.now, sleep: clock.sleep }).execute(click('Send'), stepCtx(d.driver, { deadline: clock.now() + 60_000 }));
    expect(o.status).toBe('pass');
    expect(d.dispatched).toHaveLength(1);
  });

  it('says it stayed disabled, and does not click', async () => {
    const clock = fakeClock();
    const d = spyDriver(s);
    const o = await engine({ now: clock.now, sleep: clock.sleep }).execute(click('Send'), stepCtx(d.driver, { deadline: clock.now() + 60_000 }));
    expect(o.status).toBe('fail');
    expect(d.dispatched).toEqual([]);
    expect(o.reason).toContain('"Send"');
    expect(o.reason).toMatch(/disabled/);
  });
});

describe('auto-wait: hover waits for the target to be there, not to be enabled', () => {
  // People hover a disabled control to read its tooltip ("why can't I publish?"): that is not a reason to wait ten seconds.
  const off = st('off', { elements: [{ ref: '@e2', role: 'button', name: 'Publish', region: MAIN, states: ['disabled'] }] });

  it('hovers a disabled target at once', async () => {
    const clock = fakeClock();
    const d = spyDriver(spec([off]));
    const o = await engine({ now: clock.now, sleep: clock.sleep }).execute({ event: { kind: 'hover' }, targetName: 'Publish', guards: { 'no-change': 'off' } }, stepCtx(d.driver, { deadline: clock.now() + 60_000 }));
    expect(o.status).toBe('pass');
    expect(d.dispatched).toEqual([{ kind: 'hover', target: { ref: '@e2' } }]);
    expect(clock.slept()).toBe(0);
  });

  it('still waits for a hover target that is not there, and a click on the same disabled button still waits', async () => {
    const clock = fakeClock();
    const d = spyDriver(spec([off]));
    const absent = await engine({ now: clock.now, sleep: clock.sleep }).execute({ event: { kind: 'hover' }, targetName: 'Nope' }, stepCtx(d.driver, { deadline: clock.now() + 60_000 }));
    expect(absent.status).toBe('fail');
    expect(clock.slept()).toBeGreaterThanOrEqual(9_750);
    const c2 = fakeClock();
    const click = await engine({ now: c2.now, sleep: c2.sleep }).execute({ event: { kind: 'click' }, targetName: 'Publish' }, stepCtx(spyDriver(spec([off])).driver, { deadline: c2.now() + 60_000 }));
    expect(click.reason).toMatch(/disabled/);
  });
});

describe('auto-wait: a tie is not waited on for long', () => {
  it('two elements with the name fail after a short grace, with the unique-target message', async () => {
    const clock = fakeClock();
    const d = spyDriver(spec([st('a', { elements: [{ ref: '@e1', role: 'button', name: 'Send', region: MAIN }, { ref: '@e2', role: 'button', name: 'Send', region: [{ role: 'dialog' }] }] })]));
    const o = await engine({ now: clock.now, sleep: clock.sleep }).execute(click('Send'), stepCtx(d.driver, { deadline: clock.now() + 60_000 }));
    expect(o.status).toBe('fail');
    expect(o.reason).toContain('matches 2 buttons');
    expect(clock.slept()).toBeLessThanOrEqual(2000);
    expect(d.dispatched).toEqual([]);
  });

  it('a tie that clears while it waits is acted on', async () => {
    const clock = fakeClock();
    const tied = st('tied', { elements: [{ ref: '@e1', role: 'button', name: 'Send', region: MAIN }, { ref: '@e2', role: 'button', name: 'Send', region: MAIN }] });
    const one = st('one', { elements: [{ ref: '@e2', role: 'button', name: 'Send', region: MAIN }] });
    const d = drifting(spec([tied, one, SENT], [tr('one', 'click', 'sent', '@e2')]), 'one', 3);
    const o = await engine({ now: clock.now, sleep: clock.sleep }).execute(click('Send'), stepCtx(d.driver, { deadline: clock.now() + 60_000 }));
    expect(o.status).toBe('pass');
  });
});

describe('auto-wait: the time limit', () => {
  const never = spec([BUSY]);
  const waited = async (step: JourneyStep, over: Parameters<typeof stepCtx>[1] = {}, opts: Parameters<typeof engine>[0] = {}): Promise<number> => {
    const clock = fakeClock();
    const d = spyDriver(never);
    await engine({ now: clock.now, sleep: clock.sleep, ...opts }).execute(step, stepCtx(d.driver, { deadline: clock.now() + 600_000, ...over }));
    return clock.slept();
  };

  it('is 10 s by default', async () => {
    const t = await waited(click('Send'));
    expect(t).toBeGreaterThanOrEqual(9_750);
    expect(t).toBeLessThanOrEqual(10_000);
  });

  it('a step can set it, and the step beats the session or journey, which beats the pod default', async () => {
    expect(await waited(click('Send', { guards: { actionTimeoutMs: 2_000 } }))).toBeLessThanOrEqual(2_000);
    expect(await waited(click('Send'), { guards: { actionTimeoutMs: 3_000 } })).toBeLessThanOrEqual(3_000);
    expect(await waited(click('Send', { guards: { actionTimeoutMs: 1_000 } }), { guards: { actionTimeoutMs: 30_000 } })).toBeLessThanOrEqual(1_000);
    expect(await waited(click('Send'), {}, { actionTimeoutMs: 4_000 })).toBeLessThanOrEqual(4_000);
    expect(await waited(click('Send'), { guards: { actionTimeoutMs: 20_000 } })).toBeGreaterThan(15_000);
  });

  it('0 turns the wait off: the old behaviour, an immediate failure', async () => {
    expect(await waited(click('Send', { guards: { actionTimeoutMs: 0 } }))).toBe(0);
    const clock = fakeClock();
    const d = spyDriver(never);
    const o = await engine({ now: clock.now, sleep: clock.sleep }).execute(click('Send', { guards: { actionTimeoutMs: 0 } }), stepCtx(d.driver));
    expect(o.status).toBe('fail');
    expect(o.reason).toMatch(/was not found/);
    expect(o.reason).not.toMatch(/waited/i);
  });

  it('never waits past the step deadline', async () => {
    const clock = fakeClock();
    const d = spyDriver(never);
    await engine({ now: clock.now, sleep: clock.sleep }).execute(click('Send', { guards: { actionTimeoutMs: 60_000 } }), stepCtx(d.driver, { deadline: clock.now() + 3_000 }));
    expect(clock.slept()).toBeLessThanOrEqual(3_000);
  });

  it('the step budget holds the whole wait for the target on top of the step\'s own wait', () => {
    const press = { event: { kind: 'press' as const } };
    const click = { event: { kind: 'click' as const }, targetName: 'Send' };
    expect(stepBudgetMs(press)).toBe(30_000); // nothing to wait for
    expect(stepBudgetMs({ ...click, wait: { for: { kind: 'text', contains: 'x' }, timeoutMs: 120_000 } })).toBe(120_000 + 15_000 + 10_000); // a Echo answer still has its 15 s after a 10 s wait for Send
    expect(stepBudgetMs(click)).toBe(30_000 + 10_000);
    expect(stepBudgetMs({ ...click, guards: { actionTimeoutMs: 60_000 } })).toBe(30_000 + 60_000);
    expect(stepBudgetMs(click, { actionTimeoutMs: 60_000 })).toBe(30_000 + 60_000);
    expect(stepBudgetMs({ ...click, guards: { actionTimeoutMs: 0 } })).toBe(30_000);
    expect(stepBudgetMs({ event: { kind: 'click' as const }, selector: { by: 'css' as const, value: '#send' } })).toBe(30_000); // handed to the browser as it is: no wait
    expect(stepBudgetMs({ event: { kind: 'navigate' as const, payload: '/x' }, when: { if: { kind: 'dialog' as const, state: 'open' as const }, withinMs: 5_000 } })).toBe(35_000);
  });

  it('is accepted by the schemas, as a whole number of milliseconds up to two minutes', () => {
    expect(guardSettingsSchema.safeParse({ actionTimeoutMs: 15_000 }).success).toBe(true);
    expect(guardSettingsSchema.safeParse({ actionTimeoutMs: 0 }).success).toBe(true);
    expect(guardSettingsSchema.safeParse({ actionTimeoutMs: -1 }).success).toBe(false);
    expect(guardSettingsSchema.safeParse({ actionTimeoutMs: 120_001 }).success).toBe(false);
    expect(guardSettingsSchema.safeParse({ actionTimeoutMs: 1.5 }).success).toBe(false);
    expect(journeyStepSchema.safeParse({ event: { kind: 'click' }, targetName: 'Send', guards: { actionTimeoutMs: 20_000 } }).success).toBe(true);
    // the usual slip is named
    const slip = journeyStepSchema.safeParse({ event: { kind: 'click' }, targetName: 'Send', actionTimeoutMs: 20_000 });
    expect(slip.success).toBe(false);
    expect(JSON.stringify(slip)).toContain('actionTimeoutMs');
    expect(JSON.stringify(slip)).toContain('guards');
  });
});

describe('auto-wait: which actions it covers', () => {
  const clock = fakeClock();
  const cases: Array<[string, JourneyStep]> = [
    ['click', click('Send')],
    ['hover', { event: { kind: 'hover' }, targetName: 'Send' }],
    ['fill', { event: { kind: 'fill', payload: 'x' }, targetName: 'Prompt' }],
    ['type', { event: { kind: 'type', payload: 'x' }, targetName: 'Prompt' }],
    ['select', { event: { kind: 'select', payload: 'Weekly' }, targetName: 'Cadence' }],
    ['check', { event: { kind: 'check' }, targetName: 'Agree' }],
    ['uncheck', { event: { kind: 'uncheck' }, targetName: 'Agree' }],
    ['setDate', { event: { kind: 'setDate', payload: '2026-12-01' }, targetName: 'Date' }],
  ];
  for (const [kind, step] of cases) {
    it(`${kind} waits for its target`, async () => {
      const c = fakeClock();
      const d = spyDriver(spec([BUSY]));
      const o = await engine({ now: c.now, sleep: c.sleep }).execute(step, stepCtx(d.driver, { deadline: c.now() + 60_000 }));
      expect(o.status).toBe('fail');
      expect(c.slept(), kind).toBeGreaterThanOrEqual(9_750);
      expect(d.dispatched, kind).toEqual([]);
      void clock;
    });
  }

  it('a date field is waited for too, and found when it appears', async () => {
    const c = fakeClock();
    const withDate = st('plan', { elements: [], dateFields: [{ name: 'Date', kind: 'date', region: MAIN, segments: [{ ref: '@e10', unit: 'month', value: '' }, { ref: '@e11', unit: 'day', value: '' }, { ref: '@e12', unit: 'year', value: '' }] }] });
    const d = drifting(spec([BUSY, withDate]), 'plan', 3);
    const o = await engine({ now: c.now, sleep: c.sleep }).execute({ event: { kind: 'setDate', payload: '2026-12-01' }, targetName: 'Date' }, stepCtx(d.driver, { deadline: c.now() + 60_000 }));
    expect(o.status).toBe('pass');
    expect(d.dateCalls).toEqual(['2026-12-01']);
  });

  it('press, scroll, navigate, back, wait and script do not wait: they have no target', async () => {
    for (const event of [{ kind: 'press', payload: 'Enter' }, { kind: 'scroll', payload: 'down' }, { kind: 'navigate', payload: 'http://fixture/busy' }, { kind: 'back' }] as const) {
      const c = fakeClock();
      const d = spyDriver(spec([BUSY]));
      await engine({ now: c.now, sleep: c.sleep }).execute({ event }, stepCtx(d.driver, { deadline: c.now() + 60_000 }));
      expect(c.slept(), event.kind).toBe(0);
    }
  });

  it('a selector target is handed to the browser as it is (the page cannot be asked about a CSS selector first)', async () => {
    const c = fakeClock();
    const d = spyDriver(spec([BUSY]));
    const o = await engine({ now: c.now, sleep: c.sleep }).execute({ event: { kind: 'click' }, selector: { by: 'css', value: '#send' } }, stepCtx(d.driver, { deadline: c.now() + 60_000 }));
    expect(c.slept()).toBe(0);
    expect(d.dispatched).toHaveLength(1);
    void o;
  });
});

describe('auto-wait: a step with a `when`', () => {
  it('waits for its target only once its condition holds, and a skipped step never waits', async () => {
    const c = fakeClock();
    const d = spyDriver(spec([BUSY]));
    const o = await engine({ now: c.now, sleep: c.sleep }).execute(click('Send', { when: { if: { kind: 'dialog', state: 'open' } } }), stepCtx(d.driver, { deadline: c.now() + 60_000 }));
    expect(o.status).toBe('skipped');
    expect(c.slept()).toBe(0);
  });
});
