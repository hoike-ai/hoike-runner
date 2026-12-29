import { describe, it, expect } from 'vitest';
import type { FixtureSpec, FixtureState, FixtureTransition } from '../core/driver.js';
import { TEXT_REFUSED } from '../contract/safety.js';
import { journeyStepSchema } from '../control/step-schema.js';
import type { JourneyStep } from '../control/types.js';
import { narrowTargets } from '../screens/step-resolver.js';
import { identify } from '../screens/identity.js';
import { engine, har, policy, spyDriver, stepCtx, TAG } from './test-kit.js';
import { withNamedSecrets } from '../secrets/named-secrets.js';
import { secretStoreOf } from '../secrets/store.js';

const MAIN = [{ role: 'main' }];
const NAV = [{ role: 'banner' }, { role: 'navigation', name: 'Main' }];
const FOOT = [{ role: 'contentinfo' }];

const st = (sig: string, over: Partial<FixtureState> = {}): FixtureState => ({ sig, url: `http://fixture/${sig}`, elements: [], ...over });
const tr = (fromSig: string, eventKind: FixtureTransition['eventKind'], toSig: string, targetRef?: string): FixtureTransition => ({ fromSig, eventKind, toSig, ...(targetRef ? { targetRef } : {}) });
const spec = (states: FixtureState[], transitions: FixtureTransition[] = []): FixtureSpec => ({ start: states[0]!.sig, states, transitions });

const run = async (s: FixtureSpec, step: JourneyStep, over: Parameters<typeof stepCtx>[1] = {}, opts: Parameters<typeof engine>[0] = {}) => {
  const d = spyDriver(s);
  const outcome = await engine(opts).execute(step, stepCtx(d.driver, over));
  return { outcome, ...d };
};
const click = (targetName: string, extra: Partial<JourneyStep> = {}): JourneyStep => ({ event: { kind: 'click' }, targetName, ...extra });
const idsOf = (o: { checks: Array<{ id: string; status: string }> }) => o.checks.map((c) => `${c.id}:${c.status}`);

describe('select', () => {
  const form = (selected: string): FixtureState => st(`form-${selected}`, {
    url: 'http://fixture/form',
    elements: [{ ref: '@e1', role: 'combobox', name: 'Cadence', region: MAIN, value: selected, options: [{ label: 'Weekly', selected: selected === 'Weekly' }, { label: 'Biweekly', selected: selected === 'Biweekly' }] }],
  });

  it('select of a missing option fails without dispatching and lists the options', async () => {
    const s = spec([form('Weekly')], [tr('form-Weekly', 'select', 'form-Biweekly', '@e1')]);
    const { outcome, dispatched } = await run(s, { event: { kind: 'select', payload: 'Monthly' }, targetName: 'Cadence' });
    expect(dispatched).toEqual([]);
    expect(outcome.status).toBe('fail');
    expect(outcome.reason).toBe('no such option "Monthly"; options are: Weekly, Biweekly');
    expect(idsOf(outcome)).toEqual(['guard:option:fail']);
  });

  it('select is verified after dispatch', async () => {
    const ok = spec([form('Weekly'), form('Biweekly')], [tr('form-Weekly', 'select', 'form-Biweekly', '@e1')]);
    const pass = await run(ok, { event: { kind: 'select', payload: 'Biweekly' }, targetName: 'Cadence' });
    expect(pass.outcome.status).toBe('pass');
    expect(pass.outcome.changes.values).toEqual([{ target: 'combobox "Cadence" in main', before: 'Weekly', after: 'Biweekly' }]);

    // The click "worked" (the page changed) but the combobox did not take the option: agent-browser would say success.
    const wrong = st('form-bad', { url: 'http://fixture/form', elements: form('Weekly').elements, text: [{ text: 'Something else changed', region: MAIN }] });
    const bad = await run(spec([form('Weekly'), wrong], [tr('form-Weekly', 'select', 'form-bad', '@e1')]), { event: { kind: 'select', payload: 'Biweekly' }, targetName: 'Cadence' });
    expect(bad.outcome.status).toBe('fail');
    expect(idsOf(bad.outcome)).toEqual(['guard:value:fail']);
    expect(bad.outcome.reason).toContain('the selection is "Weekly"');
  });

  it('a guard set to off or warn lets a wrong select through and says so', async () => {
    const wrong = st('form-bad', { url: 'http://fixture/form', elements: form('Weekly').elements, text: [{ text: 'x', region: MAIN }] });
    const s = spec([form('Weekly'), wrong], [tr('form-Weekly', 'select', 'form-bad', '@e1')]);
    const off = await run(s, { event: { kind: 'select', payload: 'Biweekly' }, targetName: 'Cadence', guards: { value: 'off' } });
    expect(off.outcome.status).toBe('pass');
    expect(off.outcome.guardsSkipped).toEqual([{ id: 'guard:value', mode: 'off', source: 'step' }]);
    const warn = await run(s, { event: { kind: 'select', payload: 'Biweekly' }, targetName: 'Cadence' }, { guards: { value: 'warn' } });
    expect(warn.outcome.status).toBe('pass');
    expect(warn.outcome.warnings?.[0]).toContain('the selection is "Weekly"');
    expect(warn.outcome.checks[0]).toMatchObject({ id: 'guard:value', status: 'not-applicable', warning: true });
    expect(warn.outcome.guardsSkipped).toEqual([{ id: 'guard:value', mode: 'warn', source: 'context' }]);
    // a missing option dispatches anyway when the option guard is off
    const missing = await run(s, { event: { kind: 'select', payload: 'Monthly' }, targetName: 'Cadence', guards: { option: 'off', value: 'off' } });
    expect(missing.dispatched).toHaveLength(1);
  });
});

describe('setDate', () => {
  const dateState = st('plan', {
    url: 'http://fixture/plan',
    elements: [{ ref: '@e1', role: 'button', name: 'Save', region: MAIN }],
    dateFields: [{
      name: 'Date', kind: 'date', region: MAIN,
      segments: [{ ref: '@e10', unit: 'month', value: '' }, { ref: '@e11', unit: 'day', value: '' }, { ref: '@e12', unit: 'year', value: '' }],
    }],
  });
  const step: JourneyStep = { event: { kind: 'setDate', payload: '2026-12-01' }, targetName: 'Date' };

  it('setDate on a date field passes the value guard and fails on a mismatch', async () => {
    const ok = await run(spec([dateState]), step);
    expect(ok.outcome.status).toBe('pass');
    expect(ok.dateCalls).toEqual(['2026-12-01']);
    expect(ok.outcome.changes.values[0]).toMatchObject({ target: 'date "Date"' });
    expect(ok.outcome.target).toMatchObject({ role: 'date', name: 'Date', ref: '@e10' });

    // A driver that sets the wrong day.
    const d = spyDriver(spec([dateState]));
    const real = d.driver.setDateField.bind(d.driver);
    d.driver.setDateField = async (f, _v) => real(f, '2026-12-02');
    const bad = await engine().execute(step, stepCtx(d.driver));
    expect(bad.status).toBe('fail');
    expect(idsOf(bad)).toEqual(['guard:value:fail']);
    expect(bad.reason).toContain('day 02');
  });

  it('refuses a date that does not fit the field and a label that is not a date field, without dispatching', async () => {
    const wrongKind = await run(spec([dateState]), { event: { kind: 'setDate', payload: '18:00' }, targetName: 'Date' });
    expect(wrongKind.outcome.status).toBe('fail');
    expect(wrongKind.outcome.reason).toContain('invalid_step');
    expect(wrongKind.dateCalls).toEqual([]);
    const noField = await run(spec([dateState]), { event: { kind: 'setDate', payload: '2026-12-01' }, targetName: 'Save', guards: { actionTimeoutMs: 0 } });
    expect(noField.outcome.status).toBe('fail');
    expect(noField.outcome.reason).toContain('is not a date field');
  });
});

describe('no-change guard', () => {
  const page = spec([st('a', { elements: [{ ref: '@e1', role: 'button', name: 'Save', region: MAIN }] })]);

  it('a click that changes nothing fails guard:no-change unless allowed', async () => {
    const failed = await run(page, click('Save'));
    expect(failed.outcome.status).toBe('fail');
    expect(idsOf(failed.outcome)).toEqual(['guard:no-change:fail']);
    expect(failed.outcome.changes.none).toBe(true);
    expect(failed.outcome.reason).toContain('nothing changed');

    const allowed = await run(page, click('Save', { allow: ['no-change'] }));
    expect(allowed.outcome.status).toBe('pass');
    expect(allowed.outcome.guardsSkipped).toEqual([{ id: 'guard:no-change', mode: 'off', source: 'step' }]);

    const off = await run(page, click('Save', { guards: { 'no-change': 'off' } }));
    expect(off.outcome.status).toBe('pass');
    const warn = await run(page, click('Save'), { guards: { 'no-change': 'warn' } });
    expect(warn.outcome.status).toBe('pass');
    expect(warn.outcome.warnings).toHaveLength(1);
  });

  it('the environment flag turns the guard off, and a step can turn it back on', async () => {
    const off = await run(page, click('Save'), {}, { flags: { noChangeGuard: 'off' } });
    expect(off.outcome.status).toBe('pass');
    expect(off.outcome.guardsSkipped).toEqual([{ id: 'guard:no-change', mode: 'off', source: 'flag' }]);
    const on = await run(page, click('Save', { guards: { 'no-change': 'on' } }), {}, { flags: { noChangeGuard: 'off' } });
    expect(on.outcome.status).toBe('fail');
  });

  it('a scroll that changes nothing passes', async () => {
    const { outcome } = await run(page, { event: { kind: 'scroll', payload: 'down' } });
    expect(outcome.status).toBe('pass');
    expect(outcome.checks).toEqual([]);
    expect(outcome.changes.none).toBe(true);
  });

  it('a click that changes the page passes and reports what changed', async () => {
    const s = spec(
      [st('a', { elements: [{ ref: '@e1', role: 'button', name: 'Plan', region: MAIN }] }), st('b', { url: 'http://fixture/plan', elements: [{ ref: '@e2', role: 'heading', name: 'Plan a study', region: MAIN }], dialogs: [{ role: 'dialog', name: 'Plan' }], text: [{ text: 'Pick a date', region: MAIN }] })],
      [tr('a', 'click', 'b', '@e1')],
    );
    const { outcome } = await run(s, click('Plan'));
    expect(outcome.status).toBe('pass');
    expect(outcome.changes).toMatchObject({ none: false, url: { from: 'http://fixture/a', to: 'http://fixture/plan' }, newScreen: true, dialogsOpened: ['dialog "Plan"'], added: ['heading "Plan a study" in main'], removed: ['button "Plan" in main'], textAdded: ['Pick a date'] });
  });
});

describe('writes', () => {
  const states = (network: unknown[]): FixtureSpec => spec(
    [st('a', { elements: [{ ref: '@e1', role: 'button', name: 'Save', region: MAIN }] }), st('b', { elements: [], text: [{ text: 'Saved', region: MAIN }], network })],
    [tr('a', 'click', 'b', '@e1')],
  );

  it('an unscoped write request fails guard:unscoped-write and warn mode records it', async () => {
    const s = states([har('POST', 'http://fixture/api/groups', 200)]);
    const failed = await run(s, click('Save'), { writePolicy: policy });
    expect(failed.outcome.status).toBe('fail');
    expect(idsOf(failed.outcome)).toEqual(['guard:unscoped-write:fail']);
    expect(failed.outcome.writes).toEqual([{ method: 'POST', path: '/api/groups', status: 200, class: 'unscoped' }]);

    const warned = await run(s, click('Save'), { writePolicy: policy }, { flags: { unscopedWrites: 'warn' } });
    expect(warned.outcome.status).toBe('pass');
    expect(warned.outcome.checks[0]).toMatchObject({ id: 'guard:unscoped-write', status: 'not-applicable', warning: true });
    expect(warned.outcome.warnings?.[0]).toContain('POST /api/groups 200');
    expect(warned.outcome.guardsSkipped).toEqual([{ id: 'guard:unscoped-write', mode: 'warn', source: 'flag' }]);

    // A GET is a read and never trips it.
    const read = await run(states([har('GET', 'http://fixture/api/groups', 200)]), click('Save'), { writePolicy: policy });
    expect(read.outcome.status).toBe('pass');
    expect(read.outcome.writes).toEqual([]);
  });

  it('a scoped write outside the allowlist warns by default, is recorded not-allowed, and fails guard:write-not-allowed when strict', async () => {
    const s = states([har('POST', 'http://fixture/api/billing/charge', 200)]);
    const warned = await run(s, click('Save'), { writes: 'scoped', writePolicy: policy });
    expect(warned.outcome.status).toBe('pass');
    expect(warned.outcome.writes).toMatchObject([{ path: '/api/billing/charge', class: 'not-allowed' }]);
    expect(warned.outcome.warnings?.[0]).toContain('write outside the allowlist');
    expect(warned.outcome.guardsSkipped).toBeUndefined(); // the default is not an override

    for (const guards of [{ strict: true }, { 'write-not-allowed': 'on' as const }]) {
      const strict = await run(s, click('Save'), { writes: 'scoped', writePolicy: policy, guards });
      expect(strict.outcome.status, JSON.stringify(guards)).toBe('fail');
      expect(idsOf(strict.outcome)).toEqual(['guard:write-not-allowed:fail']);
    }
    const stepStrict = await run(s, click('Save', { guards: { strict: true } }), { writes: 'scoped', writePolicy: policy });
    expect(stepStrict.outcome.status).toBe('fail');
    const stepLoose = await run(s, click('Save', { guards: { strict: false } }), { writes: 'scoped', writePolicy: policy, guards: { strict: true } });
    expect(stepLoose.outcome.status).toBe('pass');

    const inScope = await run(states([har('POST', 'http://fixture/api/groups', 200)]), click('Save'), { writes: 'scoped', writePolicy: policy });
    expect(inScope.outcome.writes).toMatchObject([{ class: 'in-scope' }]);
    expect(inScope.outcome.warnings).toBeUndefined();
  });

  it('a live connection that could not be stopped fails the step, whatever its guards say', async () => {
    const d = spyDriver(states([]));
    d.driver.endObservation = async () => ({ console: [], network: [], guardGaps: ['the page opened a live connection'] });
    const outcome = await engine().execute(click('Save', { guards: { strict: false } }), stepCtx(d.driver, { writePolicy: policy }));
    expect([outcome.status, outcome.reason]).toEqual(['fail', 'read_only: the page opened a live connection']);
    expect(JSON.stringify(outcome)).not.toContain('guardGaps');
  });

  it('notes a dialog that covers the page, and whether the rest was read', async () => {
    for (const [covered, said] of [['read', /^A dialog covers the page\. .*were read too/], ['unread', /^A dialog covers the page\. .*could not be read/]] as const) {
      const d = spyDriver(states([]));
      const real = d.driver.snapshot.bind(d.driver);
      d.driver.snapshot = async () => ({ ...(await real()), covered });
      const outcome = await engine().execute(click('Save'), stepCtx(d.driver, { writePolicy: policy }));
      expect(outcome.status).toBe('pass');
      expect(outcome.warnings).toEqual([expect.stringMatching(said)]);
    }
  });

  describe('when the network cannot be watched', () => {
    const lost = (how: 'begin' | 'end' | 'flag') => (d: ReturnType<typeof spyDriver>['driver']): void => {
      if (how === 'begin') d.beginObservation = async () => { throw new Error('har start failed'); };
      if (how === 'end') {
        d.endObservation = async () => ({ console: [], network: [], networkUnavailable: true });
      }
      if (how === 'flag') d.endObservation = async () => { throw new Error('boom'); };
    };
    const runLost = async (how: 'begin' | 'end' | 'flag', step: JourneyStep, over: Parameters<typeof stepCtx>[1] = {}, opts: Parameters<typeof engine>[0] = {}) => {
      const d = spyDriver(states([har('POST', 'http://fixture/api/groups', 200)]));
      lost(how)(d.driver);
      const outcome = await engine(opts).execute(step, stepCtx(d.driver, { writePolicy: policy, ...over }));
      return { outcome, ...d };
    };

    it('a read-only step does not act when writes cannot be checked, and says why', async () => {
      const r = await runLost('begin', click('Save'));
      expect(r.dispatched).toEqual([]);
      expect(r.outcome.status).toBe('fail');
      expect(idsOf(r.outcome)).toEqual(['guard:network-evidence:fail']);
      expect(r.outcome.reason).toContain('writes could not be checked');
    });

    it('a step that already ran when the evidence was lost fails afterwards, with the same check', async () => {
      for (const how of ['end', 'flag'] as const) {
        const r = await runLost(how, click('Save'));
        expect(r.dispatched.length, how).toBe(1);
        expect(r.outcome.status, how).toBe('fail');
        expect(idsOf(r.outcome), how).toEqual(['guard:network-evidence:fail']);
      }
    });

    it('a scoped session still acts, with a warning; a step can turn the check off, and a passive step is untouched', async () => {
      const scoped = await runLost('begin', click('Save'), { writes: 'scoped' });
      expect(scoped.dispatched.length).toBe(1);
      expect(scoped.outcome.status).toBe('pass');
      expect(scoped.outcome.checks[0]).toMatchObject({ id: 'guard:network-evidence', status: 'not-applicable', warning: true });
      expect(scoped.outcome.warnings?.[0]).toContain('writes could not be checked');
      const strict = await runLost('begin', click('Save'), { writes: 'scoped', guards: { strict: true } });
      expect(strict.dispatched).toEqual([]);
      expect(strict.outcome.status).toBe('fail');
      const off = await runLost('begin', click('Save', { guards: { 'unscoped-write': 'off' } }));
      expect(off.dispatched.length).toBe(1);
      expect(off.outcome.status).toBe('pass');
      const wait = await runLost('begin', { event: { kind: 'wait' }, wait: { for: { kind: 'text', contains: 'Save' } } });
      expect(idsOf(wait.outcome)).not.toContain('guard:network-evidence:fail');
    });
  });

  it('a failed write request fails guard:failed-request unless allowed', async () => {
    const s = states([har('POST', 'http://fixture/api/groups', 500)]);
    const failed = await run(s, click('Save'), { writes: 'scoped', writePolicy: policy });
    expect(failed.outcome.status).toBe('fail');
    expect(idsOf(failed.outcome)).toEqual(['guard:failed-request:fail']);
    const allowed = await run(s, click('Save', { allow: ['failed-request'] }), { writes: 'scoped', writePolicy: policy });
    expect(allowed.outcome.status).toBe('pass');
    expect(allowed.outcome.guardsSkipped).toEqual([{ id: 'guard:failed-request', mode: 'off', source: 'step' }]);
  });

  describe('a write with no response (aborted by a page change, cancelled, a network error)', () => {
    // The fixture HAR with status 0 is what a request that never got a response looks like: no status in the observation.
    const noResponse = (method: string, url: string): unknown => ({ startedDateTime: '2026-11-22T12:00:00.000Z', time: 10, request: { method, url }, response: { status: 0 } });
    const aborted = states([noResponse('POST', 'http://fixture/api/trpc/meetings.getWorkspace?batch=1')]);
    const scoped = { writes: 'scoped' as const, writePolicy: { ...policy, allowed: () => ({ ok: true as const }) } };

    it('is a warning, not a failure, and says so: the navigation that follows a click aborts the request it started', async () => {
      const r = await run(aborted, click('Save'), scoped);
      expect(r.outcome.status).toBe('pass');
      expect(r.outcome.writes).toMatchObject([{ method: 'POST', path: '/api/trpc/meetings.getWorkspace?batch=1', class: 'in-scope' }]);
      expect(r.outcome.writes[0]).not.toHaveProperty('status');
      expect(r.outcome.checks[0]).toMatchObject({ id: 'guard:failed-request', status: 'not-applicable', warning: true });
      const text = r.outcome.warnings?.[0] ?? '';
      expect(text).toContain('POST /api/trpc/meetings.getWorkspace?batch=1');
      expect(text).toMatch(/no response/);
      expect(text).toMatch(/aborted or cancelled/);
      expect(text).toMatch(/warning, not a failure/);
      expect(text).toContain('strict');
      expect(r.outcome.guardsSkipped).toBeUndefined(); // the default, not an override
    });

    it('fails when strict, on the step or the session, and says it got no response', async () => {
      for (const [step, over] of [[click('Save', { guards: { strict: true } }), scoped], [click('Save'), { ...scoped, guards: { strict: true } }]] as const) {
        const r = await run(aborted, step, over);
        expect(r.outcome.status).toBe('fail');
        expect(idsOf(r.outcome)).toEqual(['guard:failed-request:fail']);
        expect(r.outcome.reason).toMatch(/no response/);
        expect(r.outcome.reason).toContain('meetings.getWorkspace');
      }
      // a step can say it is not strict, over a strict session
      const loose = await run(aborted, click('Save', { guards: { strict: false } }), { ...scoped, guards: { strict: true } });
      expect(loose.outcome.status).toBe('pass');
    });

    it('a 4xx or 5xx still fails by default, whatever else is aborted, and the message tells the two apart', async () => {
      const both = states([noResponse('POST', 'http://fixture/api/groups'), har('POST', 'http://fixture/api/groups/x/meetings', 503)]);
      const r = await run(both, click('Save'), scoped);
      expect(r.outcome.status).toBe('fail');
      expect(idsOf(r.outcome)).toEqual(['guard:failed-request:fail']);
      expect(r.outcome.reason).toContain('POST /api/groups/x/meetings 503');
      expect(r.outcome.reason).toMatch(/POST \/api\/groups: no response/);
    });

    it('a write Hoʻike itself blocked (billing, an invitation) is not a page change: it fails the step and says it was blocked', async () => {
      const blockedPolicy = { ...policy, blockedRoutes: ['/api/billing*', '/api/trpc/members.invite*'], allowed: () => ({ ok: true as const }) };
      const billing = states([noResponse('POST', 'http://fixture/api/billing/portal')]);
      const r = await run(billing, click('Save'), { writes: 'scoped', writePolicy: blockedPolicy });
      expect(r.outcome.status).toBe('fail');
      expect(idsOf(r.outcome)).toEqual(['guard:failed-request:fail']);
      expect(r.outcome.reason).toContain('POST /api/billing/portal');
      expect(r.outcome.reason).toMatch(/blocked by Hoʻike \(billing or outbound/);
      expect(r.outcome.reason).not.toMatch(/page change/);
      expect(r.outcome.writes[0]).toMatchObject({ path: '/api/billing/portal', blocked: true });
      // an invitation, whatever the batch's first procedure; and strict or not changes nothing, but the guard's own mode still decides
      const invite = states([noResponse('POST', 'http://fixture/api/trpc/members.invite?batch=1')]);
      expect((await run(invite, click('Save'), { writes: 'scoped', writePolicy: blockedPolicy })).outcome.status).toBe('fail');
      expect((await run(billing, click('Save', { guards: { 'failed-request': 'warn' } }), { writes: 'scoped', writePolicy: blockedPolicy })).outcome.status).toBe('pass');
      // an ordinary aborted write on the same policy is still only a warning
      expect((await run(aborted, click('Save'), { writes: 'scoped', writePolicy: blockedPolicy })).outcome.status).toBe('pass');
    });

    it('a mode of the guard still decides: warn reports both kinds, off reports neither', async () => {
      const both = states([noResponse('POST', 'http://fixture/api/groups'), har('POST', 'http://fixture/api/groups/x/meetings', 500)]);
      const warn = await run(both, click('Save', { guards: { 'failed-request': 'warn' } }), scoped);
      expect(warn.outcome.status).toBe('pass');
      expect(warn.outcome.guardsSkipped).toEqual([{ id: 'guard:failed-request', mode: 'warn', source: 'step' }]);
      expect(warn.outcome.warnings?.[0]).toMatch(/503|500/);
      const off = await run(both, click('Save', { guards: { 'failed-request': 'off' } }), scoped);
      expect(off.outcome.status).toBe('pass');
      expect(off.outcome.warnings).toBeUndefined();
      expect(off.outcome.guardsSkipped).toEqual([{ id: 'guard:failed-request', mode: 'off', source: 'step' }]);
    });
  });

  it('the console-error guard is off until asked for', async () => {
    const noisy = spec([st('a', { elements: [{ ref: '@e1', role: 'button', name: 'Save', region: MAIN }] }), st('b', { text: [{ text: 'x', region: MAIN }], console: [{ type: 'error', text: 'boom' }] })], [tr('a', 'click', 'b', '@e1')]);
    expect((await run(noisy, click('Save'))).outcome.status).toBe('pass');
    const on = await run(noisy, click('Save', { guards: { 'console-error': 'on' } }));
    expect(on.outcome.status).toBe('fail');
    expect(on.outcome.reason).toContain('boom');
    const warn = await run(noisy, click('Save', { guards: { 'console-error': 'warn' } }));
    expect(warn.outcome.status).toBe('pass');
    expect(warn.outcome.warnings?.[0]).toContain('boom');
    expect(warn.outcome.observation?.console).toEqual([{ level: 'error', text: 'boom' }]);
  });
});

describe('sensitive fields', () => {
  const login = spec([st('login', { elements: [{ ref: '@e1', role: 'textbox', name: 'Password', region: MAIN, value: '' }, { ref: '@e2', role: 'textbox', name: 'Title', region: MAIN, value: '' }] })]);

  it('a literal written in the journey, such as a wrong password, is typed into a password field', async () => {
    const { outcome, dispatched } = await run(login, { event: { kind: 'fill', payload: 'wrong-password-1' }, targetName: 'Password' });
    expect(outcome.status, outcome.reason).toBe('pass');
    expect(dispatched.map((e) => e.payload)).toEqual(['wrong-password-1']);
    const bySelector = await run(login, { event: { kind: 'type', payload: 'wrong-password-2' }, selector: { by: 'label', value: 'Password' } });
    expect(bySelector.outcome.status, bySelector.outcome.reason).toBe('pass');
    expect(bySelector.dispatched.map((e) => e.payload)).toEqual(['wrong-password-2']);
  });

  it('a literal that is one of this runner\'s saved secrets is refused, and never echoed', async () => {
    const d = spyDriver(login);
    const saved = `${'hunter'}2-${'saved'}`; // made up; built here so no secret-shaped text is in the file
    const walled = withNamedSecrets(d.driver, { secrets: secretStoreOf({ lockout_password: { value: saved, origins: ['http://fixture'] } }), allowedOrigins: () => ['http://fixture'] });
    const outcome = await engine().execute({ event: { kind: 'fill', payload: saved }, targetName: 'Password' }, stepCtx(walled));
    expect(d.dispatched).toEqual([]);
    expect(outcome.status).toBe('fail');
    expect(outcome.reason).toContain(TEXT_REFUSED);
    expect(idsOf(outcome)).toEqual(['guard:sensitive-field:fail']);
    expect(JSON.stringify(outcome)).not.toContain('hunter2-saved');
    expect(JSON.stringify(outcome)).not.toContain('lockout_password');
    // Any other text still goes in.
    const other = await engine().execute({ event: { kind: 'fill', payload: 'hunter3-wrong' }, targetName: 'Password' }, stepCtx(walled));
    expect(other.status, other.reason).toBe('pass');
  });

  it('no guard override unlocks a raw command or a single key into a password field', async () => {
    const raw = await run(login, { event: { kind: 'raw', payload: ['fill', '@e1', 'x'] } });
    expect(raw.rawCalls).toEqual([]);
    expect(raw.outcome.reason).toMatch(/sensitive_field/);
  });
});

describe('conditional steps', () => {
  const a = spec([st('a', { elements: [{ ref: '@e1', role: 'button', name: 'Go', region: MAIN }] }), st('b', { elements: [] })], [tr('a', 'click', 'b', '@e1')]);

  it('when false skips the step as a pass with a skip reason', async () => {
    const { outcome, dispatched } = await run(a, click('Go', { when: { if: { kind: 'dialog', state: 'open' } } }));
    expect(outcome.status).toBe('skipped');
    expect(outcome.reason).toBe('condition not met: a dialog is open');
    expect(dispatched).toEqual([]);
    expect(outcome.checks).toEqual([]);
    const taken = await run(a, click('Go', { when: { if: { kind: 'element', targetName: 'Go', state: 'present' } } }));
    expect(taken.outcome.status).toBe('pass');
    expect(taken.dispatched).toHaveLength(1);
  });

  it('when waits up to withinMs for the condition to become true', async () => {
    const d = spyDriver(a);
    let n = 0;
    const real = d.driver.snapshot.bind(d.driver);
    d.driver.snapshot = async () => {
      const snap = await real();
      return n++ < 3 ? snap : { ...snap, dialogs: [{ role: 'dialog', name: 'Hi' }] };
    };
    const o = await engine().execute(click('Go', { when: { if: { kind: 'dialog', state: 'open' }, withinMs: 2000 } }), stepCtx(d.driver));
    expect(o.status).toBe('pass');
  });

  it('stepRan follows an earlier skipped or taken step', async () => {
    const e = engine();
    const d = spyDriver(a);
    const ctx = stepCtx(d.driver);
    const s1: JourneyStep = { id: 's1', event: { kind: 'scroll', payload: 'down' } };
    const s2: JourneyStep = { id: 's2', event: { kind: 'scroll', payload: 'down' }, when: { if: { kind: 'dialog', state: 'open' } } };
    const after1: JourneyStep = { event: { kind: 'scroll', payload: 'up' }, when: { if: { kind: 'stepRan', stepId: 's1' } } };
    const after2: JourneyStep = { event: { kind: 'scroll', payload: 'up' }, when: { if: { kind: 'stepRan', stepId: 's2' } } };
    const notAfter2: JourneyStep = { event: { kind: 'scroll', payload: 'up' }, when: { if: { kind: 'stepRan', stepId: 's2', ran: false } } };
    const batch = await e.executeBatch([s1, s2, after1, after2, notAfter2], ctx);
    expect(batch.outcomes.map((o) => o.status)).toEqual(['pass', 'skipped', 'pass', 'skipped', 'pass']);
  });

  it('rejects condition kinds in the wrong place before any browser work', async () => {
    for (const step of [
      click('Go', { when: { if: { kind: 'request', path: '/x', outcome: 'ok' } } }),
      click('Go', { wait: { for: { kind: 'stepRan', stepId: 's1' } } }),
      click('Go', { checks: [{ kind: 'stepRan', stepId: 's1' }] }),
      { event: { kind: 'wait' } } as JourneyStep,
    ]) {
      const { outcome, dispatched } = await run(a, step);
      expect(outcome.status).toBe('fail');
      expect(outcome.reason).toMatch(/^invalid_step:/);
      expect(dispatched).toEqual([]);
    }
  });
});

describe('wait and checks', () => {
  it('a wait step polls until its condition holds, and checks run on the page after the wait', async () => {
    const a = spec([st('a', { elements: [{ ref: '@e1', role: 'button', name: 'Go', region: MAIN }] }), st('b', { text: [{ text: 'Saved', region: MAIN }] })], [tr('a', 'click', 'b', '@e1')]);
    const { outcome } = await run(a, click('Go', { wait: { for: { kind: 'text', contains: 'Saved' } }, checks: [{ kind: 'text', contains: 'Saved', id: 'saved', label: 'It says Saved' }, { kind: 'text', contains: 'Nope', id: 'nope' }] }));
    expect(outcome.status).toBe('fail');
    expect(outcome.checks.map((c) => [c.id, c.status, c.label])).toEqual([
      ['step:wait', 'pass', 'Waits until the page shows "Saved"'],
      ['step:saved', 'pass', 'It says Saved'],
      ['step:nope', 'fail', 'The page shows "Nope"'],
    ]);
  });

  it('a wait that never holds fails at its timeout without failing the guards', async () => {
    const a = spec([st('a', { elements: [{ ref: '@e1', role: 'button', name: 'Go', region: MAIN }] }), st('b', { text: [{ text: 'Almost', region: MAIN }] })], [tr('a', 'click', 'b', '@e1')]);
    const { outcome } = await run(a, click('Go', { wait: { for: { kind: 'text', contains: 'Saved' }, timeoutMs: 30 } }));
    expect(outcome.status).toBe('fail');
    expect(outcome.checks[0]).toMatchObject({ id: 'step:wait', status: 'fail' });
    expect(outcome.checks[0]!.actual).toContain('timed out after 30 ms');
    expect(outcome.timing.waitMs).toBeGreaterThanOrEqual(25);
  });

  it('a wait step (no action) just waits', async () => {
    const a = spec([st('a', { text: [{ text: 'Ready', region: MAIN }] })]);
    const { outcome, dispatched } = await run(a, { event: { kind: 'wait' }, wait: { for: { kind: 'text', contains: 'Ready' } } });
    expect(outcome.status).toBe('pass');
    expect(dispatched).toEqual([]);
  });
});

describe('templates', () => {
  const form = spec(
    [st('a', { elements: [{ ref: '@e1', role: 'textbox', name: 'Group name', region: MAIN, value: '' }] }), st('b', { elements: [{ ref: '@e1', role: 'textbox', name: 'Group name', region: MAIN, value: `Hoike QA ${TAG}` }] })],
    [tr('a', 'fill', 'b', '@e1')],
  );
  const ctxWith = { templates: { gen:{ tag: TAG, now: () => new Date('2026-11-22T12:00:00Z') } } };

  it('recordable step turns the tag back into its token', async () => {
    const literal = await run(form, { event: { kind: 'fill', payload: `Hoike QA ${TAG}` }, targetName: 'Group name', checks: [{ kind: 'text', contains: `${TAG} and ${TAG}` }] }, ctxWith);
    expect(literal.outcome.recordable.event.payload).toBe('Hoike QA {{gen.tag}}');
    expect(literal.outcome.recordable.checks![0]).toEqual({ kind: 'text', contains: '{{gen.tag}} and {{gen.tag}}' });

    // Tokens the author wrote stay as written (a date token must not freeze into today's date).
    const dated = await run(form, { event: { kind: 'fill', payload: '{{gen.text:Hoike QA}}' }, targetName: 'Group name' }, ctxWith);
    expect(dated.outcome.recordable.event.payload).toBe('{{gen.text:Hoike QA}}');
    expect(dated.outcome.status).toBe('pass'); // it resolved to "Hoike QA hk3f9a1c", which the fixture shows
    const when = await run(form, { event: { kind: 'wait' }, wait: { for: { kind: 'text', contains: '{{gen.date:+14d}}' }, timeoutMs: 5 } }, ctxWith);
    expect(when.outcome.checks[0]!.expected).toContain('2026-12-06');
    expect(when.outcome.recordable.wait!.for).toEqual({ kind: 'text', contains: '{{gen.date:+14d}}' });
    expect(journeyStepSchema.safeParse(literal.outcome.recordable).success).toBe(true);
  });

  it('an unknown template token is invalid and never dispatches', async () => {
    for (const payload of ['{{bogus.token}}', '{{fixture.group.name}}', 'oops {{gen.tag']) {
      const { outcome, dispatched } = await run(form, { event: { kind: 'fill', payload }, targetName: 'Group name' }, ctxWith);
      expect(dispatched, payload).toEqual([]);
      expect(outcome.status).toBe('fail');
      expect(outcome.reason, payload).toMatch(/^invalid_step:/);
    }
  });
});

describe('recording the acted-on element', () => {
  const links = spec([st('a', { elements: [
    { ref: '@e1', role: 'link', name: 'Join', region: NAV },
    { ref: '@e2', role: 'link', name: 'Join', region: FOOT },
    { ref: '@e3', role: 'button', name: 'Save', region: MAIN },
    { ref: '@e4', role: 'link', name: 'Save', region: NAV },
    { ref: '@e5', role: 'link', name: 'More', region: MAIN },
    { ref: '@e6', role: 'link', name: 'More', region: MAIN },
    { ref: '@e7', role: 'button', name: 'Only', region: MAIN },
  ] })]);

  const recordable = async (step: JourneyStep) => {
    const { outcome } = await run(links, { ...step, allow: ['no-change'] });
    return outcome;
  };
  /** The proof: the recorded locator selects exactly the element the step acted on. */
  const selects = (o: Awaited<ReturnType<typeof recordable>>, ref: string): boolean => {
    const rec = o.recordable;
    const exact = identify(links.states[0]!.elements.map(({ ref, role, name, region }) => ({ ref, role, name: name!, region: region! }))).filter((e) => e.name === rec.targetName);
    const r = narrowTargets(rec.targetName!, exact, rec.locator);
    return r.ok && r.el.ref === ref;
  };

  it('recordable step carries the minimal locator that selects exactly the acted-on element', async () => {
    // A unique name needs no locator, even when the author gave one.
    const only = await recordable({ event: { kind: 'click' }, targetName: 'Only', locator: { role: 'button', region: [{ role: 'main' }] } });
    expect(only.recordable.locator).toBeUndefined();
    expect(selects(only, '@e7')).toBe(true);

    // Two "Join" links: the smallest region that tells them apart.
    const join = await recordable({ event: { kind: 'click' }, targetName: 'Join', locator: { region: [{ role: 'banner' }, { role: 'navigation', name: 'Main' }] } });
    expect(join.target?.ref).toBe('@e1');
    expect(join.recordable.locator).toEqual({ region: [{ role: 'navigation' }] });
    expect(selects(join, '@e1')).toBe(true);
    const foot = await recordable({ event: { kind: 'click' }, targetName: 'Join', locator: { region: [{ role: 'contentinfo' }] } });
    expect(foot.recordable.locator).toEqual({ region: [{ role: 'contentinfo' }] });
    expect(selects(foot, '@e2')).toBe(true);

    // "Save" is a link in the nav and a button in main: the button needs a role (the link wins by default).
    const save = await recordable({ event: { kind: 'click' }, targetName: 'Save', locator: { role: 'button' } });
    expect(save.recordable.locator).toEqual({ role: 'button' });
    expect(selects(save, '@e3')).toBe(true);

    // Two identical links in the same region: an ordinal is the last resort.
    const more = await recordable({ event: { kind: 'click' }, targetName: 'More', locator: { ordinal: 2 } });
    expect(more.target?.ref).toBe('@e6');
    expect(more.recordable.locator).toMatchObject({ ordinal: 2 });
    expect(selects(more, '@e6')).toBe(true);
    for (const o of [only, join, foot, save, more]) expect(journeyStepSchema.safeParse(o.recordable).success).toBe(true);
  });

  it('a step given only a ref is recorded by name', async () => {
    const o = await recordable({ event: { kind: 'click', target: { ref: '@e7' } } });
    expect(o.recordable).toMatchObject({ event: { kind: 'click' }, targetName: 'Only' });
    expect((o.recordable.event as { target?: unknown }).target).toBeUndefined();
  });
});

describe('escape hatches', () => {
  const page = spec([st('a', { url: 'http://fixture/a', elements: [{ ref: '@e1', role: 'button', name: 'Save', region: MAIN }, { ref: '@e2', role: 'textbox', name: 'Title', region: MAIN, value: '' }] }), st('b', { url: 'http://fixture/b' })], [tr('a', 'click', 'b', '@e1')]);
  const withResults = { ...page, results: { 'document.title': 'Plan', 'get text @e1': { text: 'Save' }, 'document.cookie': '__session=abc.def; theme=dark', 'localStorage': { token: 'zzz', theme: 'dark' } } };

  it('a script step returns its scrubbed JSON result and is recorded fragile', async () => {
    const { outcome, scriptCalls } = await run(withResults, { event: { kind: 'script', payload: 'document.title' } });
    expect(scriptCalls).toEqual(['document.title']);
    expect(outcome.status).toBe('pass');
    expect(outcome.result).toBe('Plan');
    expect(outcome.recordable).toMatchObject({ event: { kind: 'script', payload: 'document.title' }, fragile: true });
    expect(journeyStepSchema.safeParse(outcome.recordable).success).toBe(true);
    // An action step is not fragile.
    const typed = await run(withResults, click('Save'));
    expect(typed.outcome.recordable.fragile).toBeUndefined();
  });

  it('a script result never carries an auth secret', async () => {
    const cookie = (await run(withResults, { event: { kind: 'script', payload: 'document.cookie' } })).outcome.result as string;
    expect(cookie).toContain('theme=dark');
    expect(cookie).not.toContain('abc.def');
    const storage = (await run(withResults, { event: { kind: 'script', payload: 'localStorage' } })).outcome.result as Record<string, string>;
    expect(storage).toEqual({ token: '[redacted]', theme: 'dark' });
    const huge = await run({ ...page, results: { big: { rows: Array.from({ length: 100 }, (_, i) => `row ${String(i)} ${'x'.repeat(300)}`) } } }, { event: { kind: 'script', payload: 'big' } });
    expect(huge.outcome.result).toMatchObject({ truncated: true });
  });

  it('a script that leaves the environment is sent back and fails', async () => {
    const d = spyDriver(spec([st('a', { url: 'https://staging.example.test/a' }), st('away', { url: 'https://evil.example/' })]));
    let url = 'https://staging.example.test/a';
    d.driver.snapshot = async () => ({ url, sig: 'a', elements: [] });
    d.driver.evalScript = async () => { url = 'https://evil.example/'; return { value: null, truncated: false }; };
    const opened: string[] = [];
    d.driver.open = async (u) => { opened.push(u); url = u; };
    const o = await engine().execute({ event: { kind: 'script', payload: 'location.href="https://evil.example/"' } }, stepCtx(d.driver, { allowedOrigins: ['https://staging.example.test'] }));
    expect(o.status).toBe('fail');
    expect(o.reason).toContain('left this environment');
    expect(opened).toEqual(['https://staging.example.test/a']);
  });

  it('a raw step runs an allowed verb and returns the CLI JSON; read verbs are not recordable', async () => {
    const get = await run(withResults, { event: { kind: 'raw', payload: ['get', 'text', '@e1'] } });
    expect(get.rawCalls).toEqual([['get', 'text', '@e1']]);
    expect(get.outcome.result).toEqual({ text: 'Save' });
    expect(get.outcome.readOnly).toBe(true);
    const act = await run(withResults, { event: { kind: 'raw', payload: ['click', '@e1'] } });
    expect(act.outcome.readOnly).toBeUndefined();
    expect(act.outcome.recordable).toMatchObject({ event: { kind: 'raw', payload: ['click', '@e1'] }, fragile: true });
  });

  it('a raw step refuses chat, --model, connect, close --all, other sessions and addresses off the environment', async () => {
    const refused: string[][] = [
      ['chat', 'hello'], ['click', '@e1', '--model', 'x'], ['connect', '9222'], ['close', '--all'], ['--session', 'other', 'click', '@e1'], ['state', 'save', '/tmp/s.json'],
      ['upload', '@e1', '/etc/passwd'], ['open', 'https://evil.example/'], ['open', 'evil.example'], ['open', 'javascript:alert(1)'],
    ];
    for (const argv of refused) {
      const { outcome, rawCalls } = await run(withResults, { event: { kind: 'raw', payload: argv } }, { allowedOrigins: ['http://fixture', 'https://staging.example.test'], baseUrl: 'https://staging.example.test' } /* the fixture page is on the environment too */);
      expect(rawCalls, argv.join(' ')).toEqual([]);
      expect(outcome.status, argv.join(' ')).toBe('fail');
      expect(outcome.reason, argv.join(' ')).toMatch(/unsupported_action|invalid_step/);
    }
    // A path after open is made absolute on this environment.
    const ok = await run(withResults, { event: { kind: 'raw', payload: ['open', '/groups'] } }, { allowedOrigins: ['http://fixture', 'https://staging.example.test'], baseUrl: 'https://staging.example.test' } /* the fixture page is on the environment too */);
    expect(ok.rawCalls).toEqual([['open', 'https://staging.example.test/groups']]);
  });

  it('script and raw steps need a payload and a driver that can run them', async () => {
    expect((await run(withResults, { event: { kind: 'script' } })).outcome.reason).toMatch(/^invalid_step:/);
    expect((await run(withResults, { event: { kind: 'raw', payload: 'get text' } })).outcome.reason).toMatch(/^invalid_step:/);
    const d = spyDriver(page);
    d.driver.evalScript = undefined as never;
    const o = await engine().execute({ event: { kind: 'script', payload: '1' } }, stepCtx(d.driver));
    expect(o.reason).toMatch(/^unsupported_action: this browser driver cannot run page scripts/);
  });
});

describe('selector targets', () => {
  const page = spec([st('a', { elements: [{ ref: '@e1', role: 'button', name: 'Save', region: MAIN }, { ref: '@e2', role: 'textbox', name: 'Search studies', region: MAIN, value: '' }] }), st('b', { url: 'http://fixture/b' })], [tr('a', 'click', 'b', '@e1')]);

  it('a css selector is handed to the driver with the kind used, and recorded as used and fragile', async () => {
    const d = spyDriver(spec([st('a', { elements: [{ ref: '@e1', role: 'button', name: 'Save', region: MAIN }] }), st('b')], [{ fromSig: 'a', eventKind: 'click', toSig: 'b' }]));
    const o = await engine().execute({ event: { kind: 'click' }, selector: { by: 'css', value: '#save-btn' } }, stepCtx(d.driver));
    expect(d.dispatched).toEqual([{ kind: 'click', target: { ref: '#save-btn' } }]);
    expect(o.status).toBe('pass');
    expect(o.recordable).toMatchObject({ selector: { by: 'css', value: '#save-btn' }, fragile: true });
    expect(o.suggestion).toBeUndefined();
    expect(journeyStepSchema.safeParse(o.recordable).success).toBe(true);
  });

  it('a text selector that names one element suggests role + name', async () => {
    const { outcome, dispatched } = await run(page, { event: { kind: 'click' }, selector: { by: 'text', value: 'Save' } });
    expect(dispatched[0]).toEqual({ kind: 'click', target: { ref: 'sel:text:Save' } });
    // the fixture driver matches transitions by ref, so nothing changed: the guard is part of the point
    expect(outcome.suggestion).toMatchObject({ targetName: 'Save', why: expect.stringContaining('role + name') });
    expect(outcome.recordable).toMatchObject({ selector: { by: 'text', value: 'Save' }, fragile: true });
    expect(outcome.target).toMatchObject({ ref: '@e1', role: 'button', name: 'Save' });
  });

  it('an @ref selector is recorded as role + name, not as a ref', async () => {
    const { outcome } = await run(page, { event: { kind: 'click' }, selector: { by: 'ref', value: '@e1' } });
    expect(outcome.status).toBe('pass');
    expect(outcome.recordable).toMatchObject({ targetName: 'Save' });
    expect(outcome.recordable.selector).toBeUndefined();
    expect(outcome.recordable.fragile).toBeUndefined();
  });

  it('a selector cannot be combined with a targetName, or used on a step with no target', async () => {
    for (const step of [
      { event: { kind: 'click' }, targetName: 'Save', selector: { by: 'css', value: '#x' } },
      { event: { kind: 'scroll', payload: 'down' }, selector: { by: 'css', value: '#x' } },
    ] as JourneyStep[]) {
      const { outcome, dispatched } = await run(page, step);
      expect(outcome.reason).toMatch(/^invalid_step:/);
      expect(dispatched).toEqual([]);
    }
  });
});

describe('batches', () => {
  const page = spec([st('a', { elements: [{ ref: '@e1', role: 'button', name: 'Save', region: MAIN }] }), st('b', { elements: [{ ref: '@e1', role: 'button', name: 'Save', region: MAIN }], text: [{ text: 'x', region: MAIN }] })], [tr('a', 'click', 'b', '@e1')]);
  const results = { ...page, results: { '1+1': 2 } };
  const mixed: JourneyStep[] = [
    { event: { kind: 'script', payload: '1+1' } },
    click('Nope', { guards: { actionTimeoutMs: 0 } }), // fails: not found (at once: the wait has its own tests)
    { event: { kind: 'raw', payload: ['get', 'title'] } },
  ];

  it('runs typed, script and raw steps in order and stops at the first failure by default', async () => {
    const d = spyDriver(results);
    const out = await engine().executeBatch(mixed, stepCtx(d.driver));
    expect(out.outcomes.map((o) => o.status)).toEqual(['pass', 'fail']);
    expect(out.stoppedAt).toBe(1);
    expect(d.rawCalls).toEqual([]);
  });

  it('continueOnFailure runs every step', async () => {
    const d = spyDriver(results);
    const out = await engine().executeBatch(mixed, stepCtx(d.driver), { continueOnFailure: true });
    expect(out.outcomes.map((o) => o.status)).toEqual(['pass', 'fail', 'pass']);
    expect(out.stoppedAt).toBeUndefined();
    expect(d.rawCalls).toEqual([['get', 'title']]);
  });
});
