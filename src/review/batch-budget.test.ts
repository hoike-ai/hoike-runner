import { describe, expect, it } from 'vitest';
import type { ReviewCommand } from '../core/driver.js';
import { REVIEW_BATCH_ALLOWANCE, REVIEW_BATCH_MIN_STALL_MS, reviewBatchBudgetMs, reviewBatchOptions } from './batch-budget.js';

// The numbers lane M hands the watchdog's API (lane P's `ReviewBatchOptions`): the budget a review batch is given is the sum of what its
// commands may take, so a slow capture is slow and not "stuck".

describe('reviewBatchBudgetMs', () => {
  it('adds up the margin, every wait, each screenshot and each page program (its own budget, else half a second)', () => {
    expect(reviewBatchBudgetMs([])).toBe(REVIEW_BATCH_ALLOWANCE.marginMs);
    expect(reviewBatchBudgetMs([{ kind: 'eval', script: 'x' }, { kind: 'screenshot' }])).toBe(2_000 + 500 + 3_000);
    expect(reviewBatchBudgetMs([{ kind: 'eval', script: 'x', budgetMs: 4_500 }, { kind: 'screenshot' }])).toBe(2_000 + 4_500 + 3_000);
    // Three segments the way the capture sends them: scroll, settle, screenshot, each.
    const seg: ReviewCommand[] = [];
    for (let i = 0; i < 3; i++) seg.push({ kind: 'eval', script: 's' }, { kind: 'wait', ms: 150 }, { kind: 'screenshot' });
    expect(reviewBatchBudgetMs(seg)).toBe(2_000 + 3 * (500 + 150 + 3_000));
  });

  it('bounds a wait, so a mistake in a caller cannot give a batch an hour', () => {
    expect(reviewBatchBudgetMs([{ kind: 'wait', ms: 3_600_000 }])).toBe(2_000 + 10_000);
    expect(reviewBatchBudgetMs([{ kind: 'wait', ms: -5 }])).toBe(2_000);
  });
});

describe('reviewBatchOptions', () => {
  it('gives the stall allowance the batch\'s budget and leaves the time limit to the watchdog\'s default for it', () => {
    const first: ReviewCommand[] = [{ kind: 'eval', script: 'bundle', budgetMs: 4_650 }, { kind: 'screenshot' }];
    expect(reviewBatchOptions(first)).toEqual({ stallMs: 9_650 });
    expect(reviewBatchOptions(first)).not.toHaveProperty('timeoutMs');
  });

  it('never watches a batch more closely than the watchdog\'s own 8 s, however small it is', () => {
    expect(reviewBatchOptions([{ kind: 'eval', script: 'x' }])).toEqual({ stallMs: REVIEW_BATCH_MIN_STALL_MS });
    expect(reviewBatchOptions([])).toEqual({ stallMs: 8_000 });
    expect(REVIEW_BATCH_MIN_STALL_MS).toBe(8_000);
  });

  it('is more than the capture\'s worst measured batch many times over (three segments: about 1.5 s measured, 12.95 s allowed)', () => {
    const three: ReviewCommand[] = [];
    for (let i = 0; i < 3; i++) three.push({ kind: 'eval', script: 's' }, { kind: 'wait', ms: 150 }, { kind: 'screenshot' });
    three.push({ kind: 'eval', script: 'restore' });
    expect(reviewBatchOptions(three).stallMs).toBeGreaterThan(8 * 1_540);
  });
});
