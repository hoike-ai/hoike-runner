import { describe, it, expect } from 'vitest';
import { nearNames, nearestName } from './near.js';
import { pickNamedElement } from '../screens/step-resolver.js';
import type { A11ySnapshot } from '../core/driver.js';

describe('nearNames: the names a missing target probably meant', () => {
  const names = ['Plan with Echo →', 'Cancel', 'Add a study', '+ Add a study', 'Start prep', 'Save'];
  it('finds the same words with an arrow, other case, spacing or punctuation', () => {
    expect(nearNames('Plan with Echo', names)).toEqual(['Plan with Echo →']);
    expect(nearNames('plan  with echo →', names)).toEqual(['Plan with Echo →']);
    expect(nearNames('Add a study', names)).toEqual(['+ Add a study']); // the name it was written as is not offered back
  });
  it('finds a name that contains it, and a typo', () => {
    expect(nearNames('prep', names)).toEqual(['Start prep']);
    expect(nearNames('Savve', names)).toEqual(['Save']);
  });
  it('says nothing when nothing is close, and caps the list', () => {
    expect(nearNames('Delete the group', names)).toEqual([]);
    expect(nearNames('x', names)).toEqual([]);
    expect(nearNames('study', ['A study', 'B study', 'C study', 'D study'])).toHaveLength(3);
  });
  it('nearestName finds a plural, another case and a typo', () => {
    expect(nearestName('check', ['checks', 'wait'])).toBe('checks');
    expect(nearestName('WaitFor', ['wait', 'checks'])).toBeUndefined(); // too far: the schema's advice table handles it
    expect(nearestName('targetNam', ['targetName', 'locator'])).toBe('targetName');
  });
});

describe('a target that is not on the page names the near miss', () => {
  const snap: A11ySnapshot = { url: 'https://s/x', sig: 's', elements: [{ ref: '@e1', role: 'button', name: 'Plan with Echo →' }, { ref: '@e2', role: 'button', name: 'Cancel' }] };
  it('says which name to use, and that names are exact', () => {
    const r = pickNamedElement('Plan with Echo', undefined, snap);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.diff.message).toBe('step target "Plan with Echo" was not found on the page; did you mean "Plan with Echo →"? Names are matched exactly');
  });
  it('keeps the plain message when nothing is close', () => {
    const r = pickNamedElement('Nope', undefined, snap);
    if (!r.ok) expect(r.diff.message).toBe('step target "Nope" was not found on the page');
  });
});
