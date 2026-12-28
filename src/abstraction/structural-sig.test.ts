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

  describe('repeated rows', () => {
    const MAIN = [{ role: 'main' }];
    const NAV = [{ role: 'navigation', name: 'Main' }];
    const el = (role: string, name: string, region = MAIN) => ({ ref: '@e', role, name, region });
    const sigOf = (els: ReturnType<typeof el>[]): string => structuralSignature(snap(els));
    const people = (n: number, first = 0): string[] => Array.from({ length: n }, (_, i) => `Person ${String.fromCharCode(97 + ((first + i) % 26))}${String.fromCharCode(97 + i)}`);
    const NEW = el('button', 'New person');

    it.each<[string, (name: string) => ReturnType<typeof el>[]]>([
      ['links', (n) => [el('link', n)]],
      ['a link and its buttons', (n) => [el('link', n), el('button', 'Edit'), el('button', 'Archive')]],
      ['a link and a button named after it', (n) => [el('link', n), el('button', `Edit ${n}`)]],
      ['the cells of a table, with a button', (n) => [el('cell', n), el('cell', `${n}@example.com`), el('cell', 'Active'), el('button', 'Edit')]],
      ['cards of a heading and a link', (n) => [el('heading', n), el('link', 'Read more')]],
    ])('3 or 30 of them, or others, are one look: %s', (_what, row) => {
      const three = sigOf([NEW, ...people(3).flatMap(row)]);
      expect(sigOf([NEW, ...people(30).flatMap(row)])).toBe(three);
      expect(sigOf([NEW, ...people(5, 9).flatMap(row)])).toBe(three);
      expect(sigOf([NEW])).not.toBe(three);
    });

    it('a row with a part of its own, in the middle, does not make the rest count', () => {
      const rows = (n: number) => people(n).map((p) => el('link', p));
      expect(sigOf([...rows(3), el('button', 'Pinned'), ...rows(9)])).toBe(sigOf([...rows(12), el('button', 'Pinned'), ...rows(4)]));
    });

    it('a menu, a form and a set of buttons are not rows: one more of them is another look', () => {
      const menu = ['Home', 'Books', 'People'].map((n) => el('link', n, NAV));
      const form = ['Name', 'Email', 'Phone'].map((n) => el('textbox', n));
      const buttons = ['Save', 'Cancel', 'Archive'].map((n) => el('button', n));
      expect(sigOf([...menu, el('link', 'Prices', NAV)])).not.toBe(sigOf(menu));
      expect(sigOf([...form, el('textbox', 'City')])).not.toBe(sigOf(form));
      expect(sigOf([...buttons, el('button', 'Copy')])).not.toBe(sigOf(buttons));
    });

    it('one more button on every row is another look', () => {
      const rows = (...buttons: string[]) => people(4).flatMap((p) => [el('link', p), ...buttons.map((b) => el('button', b))]);
      expect(sigOf(rows('Edit', 'Archive'))).not.toBe(sigOf(rows('Edit')));
    });
  });

  it('handles elements with no name', () => {
    expect(structuralSignature(snap([{ ref: '@e1', role: 'generic' }]))).toBe('generic:');
  });
});
