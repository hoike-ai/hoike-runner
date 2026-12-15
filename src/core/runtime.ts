import type { RunnableTest, Diff, StateDiff } from './types.js';
import { stateDiffFrom } from './types.js';
import type { BrowserDriver } from './driver.js';
import { evaluatePredicate, type RowStore } from './oracle.js';
import type { Recorder } from './recorder.js';
import type { InvariantRegistry } from './invariants.js';

export interface RunDeps {
  driver: BrowserDriver;
  store: RowStore;
  recorder: Recorder;
  invariants: InvariantRegistry;
}

export interface TransitionResult {
  expectationId: string;
  verdict: 'pass' | 'fail';
  pre: StateDiff;
  post: StateDiff;
  observedSig: string;
}

export async function runExpectation(
  exp: RunnableTest,
  deps: RunDeps,
  refs: Record<string, unknown>,
  ctx?: { envId?: string },
): Promise<TransitionResult> {
  const { driver, store, recorder, invariants } = deps;

  // --- Precondition: UI ---
  const preSnap = await driver.snapshot();
  const preDiffs: Diff[] = [];
  if (exp.pre.ui.value !== preSnap.sig) {
    preDiffs.push({
      kind: 'ui-mismatch', expected: exp.pre.ui.value, actual: preSnap.sig,
      message: `precondition ui: expected sig '${exp.pre.ui.value}', observed '${preSnap.sig}'`,
    });
  }
  // --- Precondition: data ---
  const preData = await evaluatePredicate(store, exp.pre.data, refs);
  preDiffs.push(...preData.diffs);
  const pre = stateDiffFrom(preDiffs);
  if (!pre.passed) {
    return { expectationId: exp.id, verdict: 'fail', pre, post: stateDiffFrom([]), observedSig: preSnap.sig };
  }

  // --- Apply the event ---
  const { seq } = await recorder.drain(Number.MAX_SAFE_INTEGER); // high-water mark before dispatch
  await driver.dispatch(exp.event);
  const postSnap = await driver.snapshot();

  // --- Postcondition: UI (per-env pin, else legacy nextSig) ---
  const postDiffs: Diff[] = [];
  const envId = ctx?.envId;
  const pin = envId !== undefined ? exp.outcome.ui?.pins?.[envId] : undefined;
  const expectedSig = pin ?? exp.outcome.ui?.nextSig;
  if (expectedSig !== undefined && expectedSig !== postSnap.sig) {
    postDiffs.push({
      kind: 'ui-mismatch', expected: expectedSig, actual: postSnap.sig,
      message: `outcome ui${pin !== undefined ? ` pin[${envId}]` : ''}: expected '${expectedSig}', observed '${postSnap.sig}'`,
    });
  }
  // --- Postcondition: data ---
  const postData = await evaluatePredicate(store, exp.outcome.data ?? {}, refs);
  postDiffs.push(...postData.diffs);

  // --- Postcondition: emitted cascade events ---
  const drained = await recorder.drain(seq);
  for (const want of exp.outcome.emitted ?? []) {
    if (!drained.events.some((e) => e.name === want.name)) {
      postDiffs.push({
        kind: 'event-missing', expected: want.name, actual: drained.events.map((e) => e.name),
        message: `outcome emitted: expected event '${want.name}', not observed`,
      });
    }
  }
  // --- Postcondition: invariants ---
  postDiffs.push(...invariants.run(exp.outcome.invariants ?? [], postSnap));

  const post = stateDiffFrom(postDiffs);
  return {
    expectationId: exp.id,
    verdict: post.passed ? 'pass' : 'fail',
    pre, post, observedSig: postSnap.sig,
  };
}
