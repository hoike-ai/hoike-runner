import { describe, it, expect } from 'vitest';
import { structuralSignature, normalizeLabel } from './structural-sig.js';
import type { A11ySnapshot } from '../core/driver.js';

const snap = (els: A11ySnapshot['elements']): A11ySnapshot => ({ url: '/p', sig: 's', elements: els });

describe('normalizeLabel', () => {
  it('lowercases, trims, collapses whitespace, erases digit runs', () => {
    expect(normalizeLabel('  3 Members ')).toBe('# members');
    expect(normalizeLabel('Order 1234 Total')).toBe('order # total');
  });
});

describe('structuralSignature', () => {
  it('produces sorted role:label tokens (canonical order)', () => {
    // After sorting: 'button:sign in' < 'textbox:email' alphabetically.
    expect(structuralSignature(snap([
      { ref: '@e1', role: 'button', name: 'Sign in' },
      { ref: '@e2', role: 'textbox', name: 'Email' },
    ]))).toBe('button:sign in|textbox:email');
  });

  it('is order-independent: same elements in different order yield the same sig', () => {
    const ab = structuralSignature(snap([
      { ref: '@e1', role: 'button', name: 'Sign in' },
      { ref: '@e2', role: 'textbox', name: 'Email' },
    ]));
    const ba = structuralSignature(snap([
      { ref: '@e2', role: 'textbox', name: 'Email' },
      { ref: '@e1', role: 'button', name: 'Sign in' },
    ]));
    expect(ab).toBe(ba);
  });

  it('collapses states differing only by data values', () => {
    const a = structuralSignature(snap([{ ref: '@e1', role: 'button', name: '3 members' }]));
    const b = structuralSignature(snap([{ ref: '@e9', role: 'button', name: '5 members' }]));
    expect(a).toBe(b);
  });

  it('handles elements with no name', () => {
    expect(structuralSignature(snap([{ ref: '@e1', role: 'generic' }]))).toBe('generic:');
  });
});
