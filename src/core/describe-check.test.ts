import { describe, it, expect } from 'vitest';
import { describeInvariant, describeStep, joinPlain } from './describe-check.js';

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

describe('describeStep', () => {
  it('adds the expected landing screen and look', () => {
    const step = { event: { kind: 'click' as const }, targetName: 'Pricing' };
    expect(describeStep(step)).toBe('Click "Pricing"');
    expect(describeStep({ ...step, expectedScreenId: 'scr_0123456789abcdef' })).toBe('Click "Pricing", landing on screen scr_0123456789abcdef');
    expect(describeStep({ ...step, expectedScreenId: 'scr_0123456789abcdef' }, 'Pricing')).toBe('Click "Pricing", landing on screen Pricing');
    expect(describeStep({ ...step, expectedSig: 'uss:v1:a' })).toBe('Click "Pricing", matching its recorded look');
  });
});
