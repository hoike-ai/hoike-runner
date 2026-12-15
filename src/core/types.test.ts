import { describe, it, expect } from 'vitest';
import type { TransitionExpectation, Diff } from './types.js';
import { emptyStateDiff, stateDiffFrom } from './types.js';

describe('core types', () => {
  it('emptyStateDiff is passing with no diffs', () => {
    const d = emptyStateDiff();
    expect(d.passed).toBe(true);
    expect(d.diffs).toEqual([]);
  });

  it('a TransitionExpectation literal type-checks and round-trips', () => {
    const exp: TransitionExpectation = {
      id: 'exp-1',
      surface: { route: '/login', role: 'anonymous' },
      pre: { ui: { value: 'sig-login' }, data: {} },
      event: { kind: 'click', target: { ref: '@e1' } },
      outcome: { ui: { nextSig: 'sig-home' }, invariants: [] },
      relevance: { codeRefs: [{ file: 'src/app/login/page.tsx' }], codeHash: 'abc' },
      lifecycle: 'proposed',
      provenance: { authoredBy: 'human', runId: 'r1', commit: 'deadbeef', date: '2026-06-22' },
    };
    expect(exp.event.kind).toBe('click');
  });

  it('stateDiffFrom marks passed=false when diffs present', () => {
    const diff: Diff = { kind: 'count', expected: 1, actual: 0, message: 'x' };
    const result = stateDiffFrom([diff]);
    expect(result.passed).toBe(false);
    expect(result.diffs).toHaveLength(1);
  });
});
