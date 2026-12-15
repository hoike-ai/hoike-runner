import { describe, it, expect } from 'vitest';
import type { A11ySnapshot } from './driver.js';
import { navHasNames, formHasControls, noErrorSurface } from './structural-invariants.js';

function snap(elements: A11ySnapshot['elements']): A11ySnapshot {
  return { url: 'https://x', sig: 'uss:1', elements };
}

describe('structural invariants', () => {
  it('navHasNames passes when all expected names present, fails otherwise', () => {
    const s = snap([
      { ref: '@1', role: 'link', name: 'Home' },
      { ref: '@2', role: 'link', name: 'Groups' },
    ]);
    expect(navHasNames.check(s, { names: ['Home', 'Groups'] })).toBeNull();
    const d = navHasNames.check(s, { names: ['Home', 'Study'] });
    expect(d?.kind).toBe('invariant-failed');
  });

  it('formHasControls checks roles are present', () => {
    const s = snap([
      { ref: '@1', role: 'textbox', name: 'Group name' },
      { ref: '@2', role: 'button', name: 'Create' },
    ]);
    expect(formHasControls.check(s, { roles: ['textbox', 'button'] })).toBeNull();
    expect(formHasControls.check(s, { roles: ['checkbox'] })?.kind).toBe('invariant-failed');
  });

  it('noErrorSurface fails when an element name matches an error pattern', () => {
    const clean = snap([{ ref: '@1', role: 'heading', name: 'Welcome' }]);
    expect(noErrorSurface.check(clean, {})).toBeNull();
    const broken = snap([{ ref: '@1', role: 'alert', name: 'Something went wrong' }]);
    expect(noErrorSurface.check(broken, {})?.kind).toBe('invariant-failed');
  });

  // The table's rows.
  const caught = (name: string, args: Record<string, unknown> = {}) =>
    noErrorSurface.check(snap([{ ref: '@1', role: 'alert', name }]), args)?.kind === 'invariant-failed';

  it.each([
    'TypeError: Cannot read properties of undefined', 'ReferenceError: x is not defined', 'ChunkLoadError', 'NullPointerException', 'System.InvalidOperationException',
    'InternalServerError', 'Error404', 'Error: try again', 'Internal Server Error', '404 Not Found', 'Application error: a client-side exception has occurred',
  ])('catches %s', (name) => { expect(caught(name)).toBe(true); });

  it.each(['Terror', 'Exceptional service', 'Terrors of the deep', 'Welcome'])('does not catch %s', (name) => { expect(caught(name)).toBe(false); });

  it('a pattern of the check\'s own matches a longer form of the word ("fail" matches "failed")', () => {
    expect(caught('Upload failed', { patterns: ['fail'] })).toBe(true);
    expect(caught('Unfailing support', { patterns: ['fail'] })).toBe(false);
  });
});
