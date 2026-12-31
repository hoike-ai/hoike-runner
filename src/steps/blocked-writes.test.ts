import { describe, it, expect } from 'vitest';
import type { BlockedWrite, FixtureSpec, FixtureState, FixtureTransition } from '../core/driver.js';
import type { JourneyStep } from '../control/types.js';
import { GUARD_NAMES } from '../control/types.js';
import { redactText } from '../replay/scrub.js';
import { engine, policy, spyDriver, stepCtx } from './test-kit.js';

// Writes the in-page guard refused before they left the browser: they are reported by the driver as `blockedWrites`, never as network
// requests, and the step engine turns them into outcomes. A read-only refusal is a failed write; a deny-list refusal belongs to `denied-write`,
// which a step can switch off to be allowed to make that call (the driver is told, so the page lets it through).

const st = (sig: string, over: Partial<FixtureState> = {}): FixtureState => ({ sig, url: `http://fixture/${sig}`, elements: [], ...over });
const tr = (fromSig: string, eventKind: FixtureTransition['eventKind'], toSig: string, targetRef?: string): FixtureTransition => ({ fromSig, eventKind, toSig, ...(targetRef ? { targetRef } : {}) });
const spec = (states: FixtureState[], transitions: FixtureTransition[] = []): FixtureSpec => ({ start: states[0]!.sig, states, transitions });
const MAIN = [{ role: 'main' }];
const click = (targetName: string, extra: Partial<JourneyStep> = {}): JourneyStep => ({ event: { kind: 'click' }, targetName, ...extra });
const idsOf = (o: { checks: Array<{ id: string; status: string }> }) => o.checks.map((c) => `${c.id}:${c.status}`);

const READ_ONLY: BlockedWrite = { method: 'POST', path: '/api/groups', reason: 'read-only', why: 'this browser is read-only' };
const DENIED: BlockedWrite = { method: 'POST', path: '/api/trpc/feedback.submit', reason: 'denied', why: 'feedback.submit emails the product team' };

const app = (blocked: BlockedWrite[]): FixtureSpec => spec(
  [st('a', { elements: [{ ref: '@e1', role: 'button', name: 'Save', region: MAIN }] }), st('b', { text: [{ text: 'Nothing saved', region: MAIN }], blockedWrites: blocked })],
  [tr('a', 'click', 'b', '@e1')],
);
const run = async (s: FixtureSpec, step: JourneyStep, over: Parameters<typeof stepCtx>[1] = {}, opts: Parameters<typeof engine>[0] = {}) => {
  const d = spyDriver(s);
  const outcome = await engine(opts).execute(step, stepCtx(d.driver, over));
  return { outcome, ...d };
};

describe('writes the in-page guard refused', () => {
  it('a write refused in a read-only browser fails the step, says it was never sent, and is listed as a write', async () => {
    const { outcome } = await run(app([READ_ONLY]), click('Save'), { writePolicy: policy });
    expect(outcome.status).toBe('fail');
    expect(outcome.writes).toEqual([{ method: 'POST', path: '/api/groups', class: 'unscoped', blocked: true, why: 'this browser is read-only' }]);
    expect(idsOf(outcome)).toContain('guard:failed-request:fail');
    expect(outcome.reason).toContain('POST /api/groups');
    expect(outcome.reason).toContain('blocked by Hoʻike before it left the browser');
    expect(outcome.reason).toContain('this browser is read-only');
    // On a pod that only warns about read-only writes, the refusal still fails the step: nothing was written, and the step did not do what it said.
    const warned = await run(app([READ_ONLY]), click('Save'), { writePolicy: policy }, { flags: { unscopedWrites: 'warn' } });
    expect(warned.outcome.status).toBe('fail');
  });

  it('a write to an address of the environment that may be the sign-in provider’s says so, and where to put it, and never that a person may list the call as one that only reads', async () => {
    const { outcome } = await run(app([{ ...READ_ONLY, path: '/v1/environment', site: 'https://api.login.test', onOpen: true }]), click('Save'), { writePolicy: policy });
    expect(outcome.status).toBe('fail');
    expect(outcome.writes[0]).toMatchObject({ path: '/v1/environment', site: 'https://api.login.test' });
    const said = outcome.checks.filter((c) => c.status === 'fail').map((c) => JSON.stringify(c)).join();
    expect(said).toContain('POST https://api.login.test/v1/environment');
    expect(said).toMatch(/If https:\/\/api\.login\.test\/? is the sign-in provider’s, move it from the environment’s addresses to the recipe’s origins/);
    expect(said).not.toContain('Calls that only read');
  });

  it('where to move the provider’s address comes first, so that a result cut at 300 characters still says it, however many calls were stopped', async () => {
    const blocked = ['/v1/environment', '/v1/client', '/v1/client/sign_ins'].map((path) => ({ ...READ_ONLY, path, site: 'https://api.login.test', onOpen: true as const }));
    const { outcome } = await run(app(blocked), click('Save'), { writePolicy: policy });
    const actual = outcome.checks.filter((c) => c.status === 'fail').map((c) => redactText(c.actual ?? '', 300));
    expect(actual.length).toBeGreaterThan(0);
    for (const a of actual) expect(a).toMatch(/^If https:\/\/api\.login\.test\/? is the sign-in provider’s, move it from the environment’s addresses to the recipe’s origins\. /);
  });

  it('a denied call fails guard:denied-write with the reason, in a read-only and in a scoped step', async () => {
    for (const writes of ['none', 'scoped'] as const) {
      const { outcome } = await run(app([DENIED]), click('Save'), { writePolicy: policy, writes });
      expect(outcome.status, writes).toBe('fail');
      expect(idsOf(outcome), writes).toContain('guard:denied-write:fail');
      expect(outcome.reason, writes).toContain('feedback.submit emails the product team');
      expect(outcome.writes[0], writes).toMatchObject({ method: 'POST', path: '/api/trpc/feedback.submit', blocked: true, why: 'feedback.submit emails the product team' });
      // It is reported once, by the guard that owns it, not again as a generic failed write.
      expect(idsOf(outcome).filter((c) => c.startsWith('guard:failed-request')), writes).toEqual([]);
    }
  });

  it('guards: {"denied-write": "off"} tells the driver to let the call through for this step only, then holds it again', async () => {
    const { outcome, driver } = await run(app([]), click('Save', { guards: { 'denied-write': 'off' } }), { writePolicy: policy, writes: 'scoped' });
    expect(outcome.status).toBe('pass');
    expect((driver as unknown as { deniedAllowedCalls: boolean[] }).deniedAllowedCalls).toEqual([true, false]);
    expect(outcome.guardsSkipped).toEqual([{ id: 'guard:denied-write', mode: 'off', source: 'step' }]);
    // A step that does not ask never touches the page's guard (no extra browser call).
    const plain = await run(app([]), click('Save'), { writePolicy: policy, writes: 'scoped' });
    expect((plain.driver as unknown as { deniedAllowedCalls: boolean[] }).deniedAllowedCalls).toEqual([]);
    // Only the step's own "off" lets a call through: "warn" means report and pass, and a call that is stopped is reported, never silently sent;
    // and a journey's or a session's setting never lifts the list for every step, because the promise is "on the step".
    const warned = await run(app([]), click('Save', { guards: { 'denied-write': 'warn' } }), { writePolicy: policy, writes: 'scoped' });
    expect((warned.driver as unknown as { deniedAllowedCalls: boolean[] }).deniedAllowedCalls).toEqual([]);
    for (const mode of ['off', 'warn'] as const) {
      const ctxWide = await run(app([]), click('Save'), { writePolicy: policy, writes: 'scoped', guards: { 'denied-write': mode } });
      expect((ctxWide.driver as unknown as { deniedAllowedCalls: boolean[] }).deniedAllowedCalls, mode).toEqual([]);
    }
  });

  it('the deny list is held again even when the step fails', async () => {
    const d = spyDriver(app([]));
    const bad = { event: { kind: 'click' }, targetName: 'No such button', guards: { 'denied-write': 'off', actionTimeoutMs: 0 } } as JourneyStep;
    await engine().execute(bad, stepCtx(d.driver, { writePolicy: policy, writes: 'scoped' })).catch(() => undefined);
    expect((d.driver as unknown as { deniedAllowedCalls: boolean[] }).deniedAllowedCalls.at(-1)).toBe(false);
  });

  it('denied-write is a guard a step can name, and it is on by default', () => {
    expect(GUARD_NAMES).toContain('denied-write');
  });
});
