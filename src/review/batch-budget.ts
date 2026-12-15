import type { ReviewBatchOptions, ReviewCommand } from '../core/driver.js';

// Lane M's numbers for the stall watchdog, in lane P's shape (`ReviewBatchOptions`): P owns the watchdog and how it takes a stall time and a
// time limit; this file owns what a review capture's batches are allowed. They come from what the commands do, and from measuring the worst
// batch a capture sends: a capture is evidence, and it must never be the reason a browser is closed, so a batch that is only slow is not "stuck".

/**
 * What a review batch is allowed to take before the watchdog treats it as held by a dialog: a wait is itself (each bounded at 10 s, as the batch's own command is); a viewport
 * screenshot at a phone's pixel ratio 3 s (measured at 0.4 to 0.9 s on a Mac, 0.4 to 0.8 s on Chromium with two CPUs, the slowest 1 s under load); a page program what it
 * says (`budgetMs`: the measurement bundle's time box and a margin), else 0.5 s; and 2 s over for the process itself.
 */
export const REVIEW_BATCH_ALLOWANCE = { screenshotMs: 3_000, evalMs: 500, marginMs: 2_000 } as const;

/** A review batch is never watched more closely than an ordinary command: the watchdog's own 8 s of silence (`DEFAULT_WATCHDOG.stallMs`) is the least it is given. */
export const REVIEW_BATCH_MIN_STALL_MS = 8_000;

export function reviewBatchBudgetMs(commands: readonly ReviewCommand[]): number {
  let ms: number = REVIEW_BATCH_ALLOWANCE.marginMs;
  for (const c of commands) {
    if (c.kind === 'wait') ms += Math.max(0, Math.min(10_000, c.ms));
    else if (c.kind === 'screenshot') ms += REVIEW_BATCH_ALLOWANCE.screenshotMs;
    else ms += c.budgetMs ?? REVIEW_BATCH_ALLOWANCE.evalMs;
  }
  return Math.round(ms);
}

/**
 * What the capture hands `driver.reviewBatch(commands, options)`: the stall allowance is the batch's budget (never under the watchdog's own 8 s). The time limit is left to the
 * watchdog's default for it (the stall, the grace and 5 s, never under the ordinary limit), so the watchdog speaks before the process is killed. A batch that is silent past
 * the budget is still taken for a held dialog: dismissed from outside, and closed after the grace.
 */
export function reviewBatchOptions(commands: readonly ReviewCommand[]): ReviewBatchOptions {
  return { stallMs: Math.max(REVIEW_BATCH_MIN_STALL_MS, reviewBatchBudgetMs(commands)) };
}
