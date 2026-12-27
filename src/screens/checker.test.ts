import { describe, it, expect } from 'vitest';
import type { A11ySnapshot } from '../core/driver.js';
import { InvariantRegistry, hasUrlInvariant } from '../core/invariants.js';
import { registerStructuralInvariants } from '../core/structural-invariants.js';
import { checkScreen, type ScreenCheckConfig } from './checker.js';

const invariants = new InvariantRegistry();
invariants.register(hasUrlInvariant);
registerStructuralInvariants(invariants);

const SNAP: A11ySnapshot = { url: 'http://fixture/groups/123456', sig: 'a', elements: [{ ref: '@e1', role: 'link', name: 'Home' }] };
const check = (config: ScreenCheckConfig = {}, snapshot = SNAP) => checkScreen(invariants, snapshot, config);

describe('checkScreen', () => {
  it('runs the four standard checks, and one nobody set up passes and says so', () => {
    const out = check();
    expect(out.map((c) => [c.checkId, c.status])).toEqual([['core/has-url', 'pass'], ['ui/no-error-surface', 'pass'], ['ui/nav-has-names', 'pass'], ['ui/form-has-controls', 'pass']]);
    expect(out.map((c) => c.note)).toEqual([undefined, undefined, 'not configured', 'not configured']);
  });

  it('checks the names and controls that were set up against the page', () => {
    const out = check({ navHasNames: { names: ['Home', 'Missing'] }, formHasControls: { roles: ['link'] } });
    expect(out.find((c) => c.checkId === 'ui/nav-has-names')?.status).toBe('fail');
    expect(out.find((c) => c.checkId === 'ui/form-has-controls')?.status).toBe('pass');
  });

  it('names the element that shows the error', () => {
    const failed = check({}, { ...SNAP, elements: [{ ref: '@e1', role: 'alert', name: 'Something went wrong' }] }).find((c) => c.checkId === 'ui/no-error-surface');
    expect(failed).toMatchObject({ status: 'fail', element: expect.stringContaining('Something went wrong') });
  });

  it('gives every result a plain description, from what was set up', () => {
    expect(check({ navHasNames: { names: ['Home', 'Pricing'] }, formHasControls: { roles: ['textbox'] } }).map((r) => r.description)).toEqual([
      'The page has an address', 'No error message is shown', 'Shows "Home" and "Pricing"', 'Has a textbox',
    ]);
  });
});
