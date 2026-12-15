import { describe, it, expect } from 'vitest';
import { enumerateCandidates } from './enumerate.js';
import type { A11ySnapshot } from '../../core/driver.js';

const snap = (els: A11ySnapshot['elements']): A11ySnapshot => ({ url: '/p', sig: 's', elements: els });

describe('enumerateCandidates', () => {
  it('maps interactive roles to plausible event kinds', () => {
    const out = enumerateCandidates(snap([
      { ref: '@e1', role: 'button', name: 'Go' },
      { ref: '@e2', role: 'textbox', name: 'Email' },
      { ref: '@e3', role: 'combobox' },
    ]));
    expect(out).toEqual([
      { ref: '@e1', role: 'button', name: 'Go', kinds: ['click'] },
      { ref: '@e2', role: 'textbox', name: 'Email', kinds: ['type', 'fill'] },
      { ref: '@e3', role: 'combobox', kinds: ['click', 'select'] },
    ]);
  });

  it('omits non-interactive elements', () => {
    const out = enumerateCandidates(snap([
      { ref: '@e1', role: 'heading', name: 'Title' },
      { ref: '@e2', role: 'link', name: 'Home' },
    ]));
    expect(out.map((c) => c.ref)).toEqual(['@e2']);
  });
});
