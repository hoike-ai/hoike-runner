import type { BrowserDriver } from '../../core/driver.js';
import { forwardOptional } from './forward.js';

/**
 * Wrap a BrowserDriver so that after every open() and every navigation-triggering
 * dispatch (navigate or click), the driver waits for snapshot stability before
 * returning control. Stability is defined as two consecutive snapshots sharing the
 * same sig. Polls up to MAX=10 times; throws if the page never settles.
 *
 * Click events are included because they can trigger full-page navigations (e.g. an
 * anchor tag without SPA interception), which cause the browser to be mid-navigation
 * when the caller immediately calls open() for the next step. Awaiting stability
 * after a click ensures any click-triggered navigation has completed before control
 * returns, so that subsequent open() calls succeed.
 *
 * Off-origin navigation is excluded at the crawler layer (same-origin bound in
 * crawler.ts), so no retry logic is needed here. open() simply calls the inner
 * open() then awaits settle; no ERR_ABORTED workaround.
 *
 * Useful for surfaces that briefly render a transitional accessibility-tree state
 * before settling to their stable structural form (e.g. /onboarding on first
 * render). Extracted from first-green.ts so it can be reused by the crawler and
 * any future run harness.
 */
/** Raw verbs after which the page may have changed. */
const SETTLE_AFTER_RAW: ReadonlySet<string> = new Set(['open', 'click', 'dblclick', 'back', 'forward', 'reload', 'pushstate', 'find']);

/** The page kept changing for as long as it was watched. It is open, and can be read as it is at any moment. */
export class PageUnsettledError extends Error {
  constructor(snapshots: number) {
    super(`withSettleOnNavigate: page did not settle after ${String(snapshots)} snapshots`);
    this.name = 'PageUnsettledError';
  }
}

export function withSettleOnNavigate(inner: BrowserDriver): BrowserDriver {
  /** Poll until two consecutive snapshots share the same sig (max 10 attempts). */
  async function awaitSettled(): Promise<void> {
    const MAX = 10;
    let prev = (await inner.snapshot()).sig;
    for (let i = 1; i < MAX; i++) {
      const next = (await inner.snapshot()).sig;
      if (next === prev) return; // stable
      prev = next;
    }
    throw new PageUnsettledError(MAX);
  }

  return {
    applyAuth: (state) => inner.applyAuth(state),
    close: () => inner.close(),
    ...forwardOptional(inner),
    dispatch: async (event) => {
      await inner.dispatch(event);
      if (event.kind === 'navigate' || event.kind === 'click') {
        await awaitSettled();
      }
    },
    open: async (url) => {
      await inner.open(url);
      await awaitSettled();
    },
    snapshot: (opts) => inner.snapshot(opts),
    // A raw command that can move the page (open, click, back, ...) settles like a typed one.
    ...(inner.raw
      ? {
          raw: async (argv: string[]) => {
            const res = await inner.raw!(argv);
            if (argv[0] !== undefined && SETTLE_AFTER_RAW.has(argv[0])) await awaitSettled().catch(() => undefined); // the command already ran: keep its result
            return res;
          },
        }
      : {}),
  };
}
