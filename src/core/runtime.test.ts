import { describe, it, expect } from 'vitest';
import { FixtureDriver } from './driver.js';
import { MemoryRowStore } from './oracle.js';
import { MemoryRecorder } from './recorder.js';
import { InvariantRegistry, hasUrlInvariant } from './invariants.js';
import { runExpectation, type RunDeps } from './runtime.js';
import type { TransitionExpectation } from './types.js';

function deps(store: MemoryRowStore, recorder: MemoryRecorder): RunDeps {
  const invariants = new InvariantRegistry();
  invariants.register(hasUrlInvariant);
  const driver = new FixtureDriver({
    start: 'sig-login',
    states: [
      { sig: 'sig-login', url: '/login', elements: [{ ref: '@login', role: 'button' }] },
      { sig: 'sig-home', url: '/home', elements: [{ ref: '@avatar', role: 'button' }] },
    ],
    transitions: [
      {
        fromSig: 'sig-login', eventKind: 'click', targetRef: '@login', toSig: 'sig-home',
        onEnter: () => {
          store.insert('sessions', { user_id: 'u1', active: true });
          recorder.note({ name: 'login_succeeded', props: { user_id: 'u1' } });
        },
      },
    ],
  });
  return { driver, store, recorder, invariants };
}

const exp: TransitionExpectation = {
  id: 'login',
  surface: { route: '/login', role: 'anonymous' },
  pre: { ui: { value: 'sig-login' }, data: { rows: { sessions: { exactly: 0 } } } },
  event: { kind: 'click', target: { ref: '@login' } },
  outcome: {
    ui: { nextSig: 'sig-home' },
    data: { rows: { sessions: { exactly: 1, where: { user_id: ':userId' }, shape: { active: true } } } },
    emitted: [{ name: 'login_succeeded' }],
    invariants: [{ id: 'core/has-url' }],
  },
  relevance: { codeRefs: [], codeHash: 'x' },
  lifecycle: 'proposed',
  provenance: { authoredBy: 'human', runId: 'r1', commit: 'c', date: '2026-06-22' },
};

describe('runExpectation', () => {
  it('passes when ui + data + emitted + invariants all hold', async () => {
    const store = new MemoryRowStore();
    const recorder = new MemoryRecorder();
    const d = deps(store, recorder);
    await d.driver.open('/login');
    const res = await runExpectation(exp, d, { userId: 'u1' });
    expect(res.verdict).toBe('pass');
    expect(res.observedSig).toBe('sig-home');
  });

  it('fails fast when the precondition does not hold', async () => {
    const store = new MemoryRowStore();
    store.insert('sessions', { user_id: 'u1', active: true }); // violates pre exactly:0
    const recorder = new MemoryRecorder();
    const d = deps(store, recorder);
    await d.driver.open('/login');
    const res = await runExpectation(exp, d, { userId: 'u1' });
    expect(res.verdict).toBe('fail');
    expect(res.pre.passed).toBe(false);
    expect(res.post.diffs).toEqual([]);
  });

  it('fails when an expected emitted event is missing', async () => {
    const store = new MemoryRowStore();
    const recorder = new MemoryRecorder();
    const d = deps(store, recorder);
    const noEmit: TransitionExpectation = {
      ...exp,
      outcome: { ...exp.outcome, emitted: [{ name: 'never_happens' }] },
    };
    await d.driver.open('/login');
    const res = await runExpectation(noEmit, d, { userId: 'u1' });
    expect(res.verdict).toBe('fail');
    expect(res.post.diffs.some((x) => x.kind === 'event-missing')).toBe(true);
  });

  it('does not crash when invariants is missing at runtime (deserialized expectation)', async () => {
    const store = new MemoryRowStore();
    const recorder = new MemoryRecorder();
    const d = deps(store, recorder);
    await d.driver.open('/login');
    const noInvariants = {
      ...exp,
      outcome: { ...exp.outcome, invariants: undefined },
    } as unknown as TransitionExpectation;
    const res = await runExpectation(noInvariants, d, { userId: 'u1' });
    expect(res.verdict).toBe('pass');
  });
});

describe('runExpectation per-env pins', () => {
  function pinExp(pins: Record<string, string>): TransitionExpectation {
    return {
      ...exp,
      id: 'pins',
      pre: { ui: { value: 'sig-login' }, data: {} },     // no data precondition
      outcome: { ui: { pins }, invariants: [] },
    };
  }

  it('passes when the pin for the run env matches the observed sig', async () => {
    const store = new MemoryRowStore();
    const recorder = new MemoryRecorder();
    const d = deps(store, recorder);
    await d.driver.open('/login');
    const res = await runExpectation(
      pinExp({ 'env-staging': 'sig-home', 'env-prod': 'sig-WRONG' }),
      d, { userId: 'u1' }, { envId: 'env-staging' },
    );
    expect(res.verdict).toBe('pass');
  });

  it('fails when the pin for the run env mismatches', async () => {
    const store = new MemoryRowStore();
    const recorder = new MemoryRecorder();
    const d = deps(store, recorder);
    await d.driver.open('/login');
    const res = await runExpectation(
      pinExp({ 'env-staging': 'sig-home', 'env-prod': 'sig-WRONG' }),
      d, { userId: 'u1' }, { envId: 'env-prod' },
    );
    expect(res.verdict).toBe('fail');
  });

  it('ignores pins when no envId is given (no pin selected → pass)', async () => {
    const store = new MemoryRowStore();
    const recorder = new MemoryRecorder();
    const d = deps(store, recorder);
    await d.driver.open('/login');
    const res = await runExpectation(pinExp({ 'env-staging': 'sig-home' }), d, { userId: 'u1' });
    expect(res.verdict).toBe('pass');
  });
});
