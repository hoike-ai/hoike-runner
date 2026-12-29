// Why a review capture is incomplete. Kept beside the measurement code, and `capture.ts` re-exports it: these are
// capture gaps (an observation's `value.gap`), not the codes an API answers, which `server/review/adapter.test.ts` reads from `src/review/*.ts`.

/**
 * Why a capture is incomplete: `bot_check` (the page shows a challenge: nothing was run on it),
 * `timeout` (a browser command or the page checks ran out of time), `budget_exhausted` (the capture's own time ran out before its last segment),
 * `capture_failed` (a screenshot, the bundle or a store failed), `browser_closed` (the browser was closed under the capture), `write_during_capture`,
 * `not_checked` (the product's knowledge could not be reached, so no automatic findings were made).
 * Three more only a compare capture has: `not_settled` (the page, its fonts or its pictures were still changing when the time ran out, so a difference may be only that),
 * `layout_cut` (the page has more than the layout list holds) and `page_cut` (the page is longer than the screenshots reach).
 */
export const CAPTURE_GAP_CODES = ['bot_check', 'timeout', 'budget_exhausted', 'capture_failed', 'browser_closed', 'write_during_capture', 'not_checked', 'not_settled', 'layout_cut', 'page_cut'] as const;
export interface CaptureGap {
  code: (typeof CAPTURE_GAP_CODES)[number];
  detail: string;
}

/** The product's knowledge could not be reached (knowledge plan section 7): without it Hoʻike can't tell what is excepted. */
export const notCheckedGap = (): CaptureGap => ({ code: 'not_checked', detail: 'Hoʻike couldn’t reach this product’s knowledge, so it made no automatic findings for this capture.' });

/** What a failed browser command says about the browser: `closed` (it is gone, so nothing more can be asked of it), `timeout`, or a plain failure. */
export function gapFromError(err: unknown): { code: CaptureGap['code']; detail: string; browserGone: boolean } {
  const name = err instanceof Error ? err.name : '';
  const detail = (err instanceof Error ? err.message : String(err)).slice(0, 200);
  if (name === 'BrowserClosedError') return { code: 'browser_closed', detail, browserGone: true };
  if (name === 'NativeDialogUnhandledError' || name === 'PageNotAnsweringError') return { code: 'timeout', detail, browserGone: true };
  if (name === 'AgentBrowserTimeoutError') return { code: 'timeout', detail, browserGone: false };
  return { code: 'capture_failed', detail, browserGone: false };
}
