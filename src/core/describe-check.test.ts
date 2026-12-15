import { describe, it, expect } from 'vitest';
import { describeInvariant, describeTest, describeStep, joinPlain } from './describe-check.js';
import type { TransitionExpectation } from './types.js';

function test(over: Partial<TransitionExpectation> = {}): TransitionExpectation {
  return {
    id: 't', surface: { route: '/pricing', role: 'anonymous' }, pre: { ui: { value: '' }, data: {} },
    event: { kind: 'navigate', payload: '/pricing' }, outcome: { invariants: [] },
    relevance: { codeRefs: [], codeHash: 'h' }, lifecycle: 'active',
    provenance: { authoredBy: 'human', runId: 'r', commit: 'c', date: 'd' }, ...over,
  };
}

describe('joinPlain', () => {
  it('joins in plain English', () => {
    expect(joinPlain([])).toBe('');
    expect(joinPlain(['a'])).toBe('a');
    expect(joinPlain(['a', 'b'])).toBe('a and b');
    expect(joinPlain(['a', 'b', 'c'])).toBe('a, b and c');
  });
});

describe('describeInvariant', () => {
  it('describes the unconfigured standard checks', () => {
    expect(describeInvariant({ id: 'core/has-url' })).toBe('The page has an address');
    expect(describeInvariant({ id: 'ui/no-error-surface' })).toBe('No error message is shown');
    expect(describeInvariant({ id: 'ui/nav-has-names' })).toBe('Navigation check: not set up');
    expect(describeInvariant({ id: 'ui/nav-has-names', args: { names: [] } })).toBe('Navigation check: not set up');
    expect(describeInvariant({ id: 'ui/form-has-controls' })).toBe('Form check: not set up');
  });
  it('lists configured nav names', () => {
    expect(describeInvariant({ id: 'ui/nav-has-names', args: { names: ['Pricing'] } })).toBe('Shows "Pricing"');
    expect(describeInvariant({ id: 'ui/nav-has-names', args: { names: ['Pricing', 'Story', 'How it works'] } }))
      .toBe('Shows "Pricing", "Story" and "How it works"');
  });
  it('shows at most six names, then "and N more"', () => {
    const names = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'];
    expect(describeInvariant({ id: 'ui/nav-has-names', args: { names } })).toBe('Shows "a", "b", "c", "d", "e", "f" and 2 more');
    expect(describeInvariant({ id: 'ui/nav-has-names', args: { names: names.slice(0, 6) } })).toBe('Shows "a", "b", "c", "d", "e" and "f"');
  });
  it('says which controls a form needs, with the right article', () => {
    expect(describeInvariant({ id: 'ui/form-has-controls', args: { roles: ['textbox', 'button'] } })).toBe('Has a textbox and a button');
    expect(describeInvariant({ id: 'ui/form-has-controls', args: { roles: ['img'] } })).toBe('Has an img');
  });
  it('falls back to the id for an unknown invariant', () => {
    expect(describeInvariant({ id: 'x/y' })).toBe('Check x/y');
  });
  it('ignores non-string args', () => {
    expect(describeInvariant({ id: 'ui/nav-has-names', args: { names: [1, null, 'A'] } })).toBe('Shows "A"');
  });
});

describe('describeTest', () => {
  it('describes each trigger', () => {
    expect(describeTest(test())).toBe('Going to /pricing');
    expect(describeTest(test({ event: { kind: 'click', target: { ref: '@e3' } } }))).toBe('Clicking @e3');
    expect(describeTest(test({ event: { kind: 'click', target: { ref: 'button:Sign in' } } }))).toBe('Clicking the "Sign in" button');
    expect(describeTest(test({ event: { kind: 'type', target: { ref: 'textbox:Email' } } }))).toBe('Typing into the "Email" textbox');
    expect(describeTest(test({ event: { kind: 'scroll' } }))).toBe('Scrolling');
    expect(describeTest(test({ event: { kind: 'back' } }))).toBe('Going back');
  });
  it('says a recorded look for nextSig and for this environment pin only', () => {
    expect(describeTest(test({ outcome: { ui: { nextSig: 'uss:v1:a' }, invariants: [] } }))).toBe('Going to /pricing, then the screen matches its recorded look');
    const pinned = test({ outcome: { ui: { pins: { env_a: 'uss:v1:a' } }, invariants: [] } });
    expect(describeTest(pinned, 'env_a')).toContain('recorded look');
    expect(describeTest(pinned, 'env_b')).toBe('Going to /pricing');
    expect(describeTest(pinned)).toBe('Going to /pricing');
  });
  it('describes data predicates, events and invariants, joined with "and"', () => {
    const t = test({
      outcome: {
        data: { rows: { orders: { exactly: 1 }, items: [{ atLeast: 2 }, { where: { a: 1 } }] } },
        emitted: [{ name: 'order.created' }],
        invariants: [{ id: 'ui/no-error-surface' }, { id: 'ui/nav-has-names', args: { names: ['Home'] } }],
      },
    });
    expect(describeTest(t)).toBe(
      'Going to /pricing, then table orders has exactly 1 row, table items has at least 2 rows, table items has rows with the expected values, ' +
      'the event "order.created" is emitted, no error message is shown and shows "Home"',
    );
  });
  it('starts from the recorded screen when there is a pre signature', () => {
    expect(describeTest(test({ pre: { ui: { value: 'uss:v1:z' }, data: {} }, outcome: { invariants: [{ id: 'core/has-url' }] } })))
      .toBe('Starting from its recorded screen, going to /pricing, then the page has an address');
  });
});

describe('describeStep', () => {
  it('adds the expected landing screen and look', () => {
    const step = { event: { kind: 'click' as const }, targetName: 'Pricing' };
    expect(describeStep(step)).toBe('Click "Pricing"');
    expect(describeStep({ ...step, expectedScreenId: 'scr_0123456789abcdef' })).toBe('Click "Pricing", landing on screen scr_0123456789abcdef');
    expect(describeStep({ ...step, expectedScreenId: 'scr_0123456789abcdef' }, 'Pricing')).toBe('Click "Pricing", landing on screen Pricing');
    expect(describeStep({ ...step, expectedSig: 'uss:v1:a' })).toBe('Click "Pricing", matching its recorded look');
  });
});
