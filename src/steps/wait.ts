import type { PageState } from './types.js';
import type { PredicateResult } from './conditions.js';

// Waits are Hoʻike-side polling with a deadline: read the page state every `pollMs` until the
// condition holds or the time runs out. Not agent-browser `wait`: this behaves the same on the fixture driver, is
// bounded by Hoʻike's own clock and needs no extra CLI verbs.

export const DEFAULT_WAIT_MS = 10_000;
export const MAX_WAIT_MS = 120_000;
/** How long a step waits for its target to be there and enabled before it acts (`guards.actionTimeoutMs`, per step, session or journey). */
export const DEFAULT_ACTION_TIMEOUT_MS = 10_000;
/** A target that matches several elements rarely stops doing so, so a tie is only given this long to clear (a page mid-transition). */
export const TIE_GRACE_MS = 1_500;

/** How long a step waits for a target whose name is only NEARLY on the page (the page says "did you mean"): a name that is wrong does not become right, but a page can still settle. */
export const NEAR_GRACE_MS = 1_500;
export const POLL_MS = 250;

export type Sleep = (ms: number, signal?: AbortSignal) => Promise<void>;

/** A sleep that ends early when the signal aborts. */
export const abortableSleep: Sleep = (ms, signal) =>
  new Promise<void>((resolve) => {
    if (signal?.aborted) return resolve();
    const done = (): void => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal?.addEventListener('abort', done, { once: true });
  });

export interface PollResult {
  holds: boolean;
  /** The last evaluation: what the page showed when the wait ended. */
  last: PredicateResult;
  state: PageState;
  polls: number;
  timedOut: boolean;
  cancelled: boolean;
  waitedMs: number;
}

/**
 * Evaluate once, then again every `pollMs` until the condition holds, `timeoutMs` have passed, the absolute `deadline`
 * (epoch ms) is reached or the signal aborts. Always evaluates at least once, on `initial` when given.
 */
export async function pollUntil(opts: {
  initial?: PageState | undefined;
  read: () => Promise<PageState>;
  test: (state: PageState) => PredicateResult;
  timeoutMs: number;
  deadline: number;
  pollMs: number;
  now: () => number;
  sleep: Sleep;
  signal?: AbortSignal | undefined;
}): Promise<PollResult> {
  const start = opts.now();
  const end = Math.min(start + opts.timeoutMs, opts.deadline);
  let state = opts.initial ?? (await opts.read());
  let polls = 1;
  let last = opts.test(state);
  for (;;) {
    if (last.holds) return { holds: true, last, state, polls, timedOut: false, cancelled: false, waitedMs: opts.now() - start };
    if (opts.signal?.aborted) return { holds: false, last, state, polls, timedOut: false, cancelled: true, waitedMs: opts.now() - start };
    const left = end - opts.now();
    if (left <= 0) return { holds: false, last, state, polls, timedOut: true, cancelled: false, waitedMs: opts.now() - start };
    await opts.sleep(Math.min(opts.pollMs, left), opts.signal);
    state = await opts.read();
    polls++;
    last = opts.test(state);
  }
}
