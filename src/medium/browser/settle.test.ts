import { describe, it, expect } from 'vitest';
import { withSettleOnNavigate } from './settle.js';
import type { BrowserDriver, A11ySnapshot } from '../../core/driver.js';
import type { EngineEvent } from '../../core/types.js';
import { parseSnapshot } from './snapshot.js';

/**
 * Build a fake BrowserDriver whose snapshot() returns sigs in the order
 * provided. After the sequence is exhausted it repeats the last sig forever.
 * open(), applyAuth(), dispatch(), close() are all no-ops that never throw.
 */
function sequenceDriver(sigs: string[]): BrowserDriver {
  let call = 0;
  const url = 'http://fake/';
  return {
    open: async (_url: string) => {},
    applyAuth: async () => {},
    dispatch: async (_event: EngineEvent) => {},
    close: async () => {},
    snapshot: async (): Promise<A11ySnapshot> => {
      const sig = sigs[Math.min(call++, sigs.length - 1)];
      return { url, sig: sig as string, elements: [] };
    },
  };
}

describe('withSettleOnNavigate', () => {
  it('settles when the first two snapshots agree (stable from the start)', async () => {
    // snapshot always returns the same sig -> first two agree immediately
    const inner = sequenceDriver(['uss:stable', 'uss:stable']);
    const wrapped = withSettleOnNavigate(inner);
    await expect(wrapped.open('http://fake/')).resolves.toBeUndefined();
    // snapshot should delegate straight through
    const snap = await wrapped.snapshot();
    expect(snap.sig).toBe('uss:stable');
  });

  it('settles after a transient first sig then stable sig', async () => {
    // First snapshot: transient, second: stable, third (and beyond): stable
    const inner = sequenceDriver(['uss:transient', 'uss:stable', 'uss:stable']);
    const wrapped = withSettleOnNavigate(inner);
    await expect(wrapped.open('http://fake/')).resolves.toBeUndefined();
    const snap = await wrapped.snapshot();
    expect(snap.sig).toBe('uss:stable');
  });

  it('waits for stability before returning from open()', async () => {
    // Two transient states, then stable. awaitSettled sees: prev=T1, then T2 (!=
    // T1), then S (!=T2), then S (==S) -> settles on 4th call total.
    const inner = sequenceDriver(['uss:t1', 'uss:t2', 'uss:stable', 'uss:stable']);
    const wrapped = withSettleOnNavigate(inner);
    await expect(wrapped.open('http://fake/')).resolves.toBeUndefined();
    const snap = await wrapped.snapshot();
    expect(snap.sig).toBe('uss:stable');
  });

  it('throws when snapshots alternate forever (never settle within MAX=10)', async () => {
    // Alternating sigs: A B A B A B ... never two consecutive equal sigs.
    // awaitSettled polls 10 times total (1 initial + 9 loop iterations) without
    // seeing a repeat pair, so it must throw.
    const alternating = Array.from({ length: 20 }, (_, i) =>
      i % 2 === 0 ? 'uss:even' : 'uss:odd',
    );
    const inner = sequenceDriver(alternating);
    const wrapped = withSettleOnNavigate(inner);
    await expect(wrapped.open('http://fake/')).rejects.toThrow(
      'withSettleOnNavigate: page did not settle after 10 snapshots',
    );
  });

  it('waits on navigate dispatch and also on click dispatch (both can trigger navigation)', async () => {
    // Both click and navigate events trigger awaitSettled; each needs two matching sigs.
    // Supply 4 stable sigs: first two consumed by click's awaitSettled, next two by navigate's.
    const inner = sequenceDriver(['uss:stable', 'uss:stable', 'uss:stable', 'uss:stable']);
    const wrapped = withSettleOnNavigate(inner);

    // click should also settle before returning
    await expect(
      wrapped.dispatch({ kind: 'click', target: { ref: 'r1' } }),
    ).resolves.toBeUndefined();

    // navigate should settle (stable sigs still available)
    await expect(
      wrapped.dispatch({ kind: 'navigate', payload: 'http://fake/page2' }),
    ).resolves.toBeUndefined();
  });
});

describe('withSettleOnNavigate on a page with live text', () => {
  it('settles when only non-interactive text changes on every snapshot (a ticking counter)', async () => {
    let n = 0;
    const live: BrowserDriver = {
      open: async () => {}, applyAuth: async () => {}, dispatch: async () => {}, close: async () => {},
      snapshot: async () => parseSnapshot({
        origin: 'http://fake/',
        refs: { e1: { role: 'link', name: 'Home' } },
        snapshot: `- banner\n  - link "Home" [ref=e1]\n- main\n  - StaticText "ticks: ${String(n++)}"`,
      }, 'http://fake/'),
    };
    await expect(withSettleOnNavigate(live).dispatch({ kind: 'click', target: { ref: '@e1' } })).resolves.toBeUndefined();
    expect(n).toBeLessThanOrEqual(3);
  });
});
