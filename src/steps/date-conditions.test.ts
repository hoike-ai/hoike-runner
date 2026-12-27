import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import type { Condition } from '../control/types.js';
import { abstractRoute } from '../abstraction/route-pattern.js';
import { parseSnapshot, type AgentSnapshotData } from '../medium/browser/snapshot.js';
import type { PageState } from './types.js';
import { evaluateCondition } from './conditions.js';
import { buildScreenView } from './screen-view.js';

// On the real recorded form (agent-browser 0.27.0): the Date field is 2026-12-01, Starts is 2027-07-15 06:05 PM, Time is empty.
// A date field is a group of spinbutton segments with no ref of its own, so a condition and the screen both have to know about it.
const load = (name: string): AgentSnapshotData => JSON.parse(readFileSync(new URL(`../medium/browser/fixtures/${name}.json`, import.meta.url), 'utf8')) as AgentSnapshotData;
const stateOf = (name: string): PageState => {
  const url = 'https://staging.example.test/groups/0f8fad5b-d9cb-469f-a165-70867728950e/meetings/new';
  return { url, route: abstractRoute(url), snapshot: parseSnapshot(load(name), url), takenAt: 'now' };
};
const filled = stateOf('snapshot-live-form-filled');
const empty = stateOf('snapshot-live-form-empty');
const result = (c: Condition, s = filled) => evaluateCondition(c, { state: s });

describe('value and element conditions on a date field', () => {
  it('the recorded form really has a date field the element list does not name', () => {
    expect(filled.snapshot.dateFields?.map((f) => `${f.kind} ${f.name}`)).toEqual(['date Date', 'datetime Starts', 'time Time']);
    expect(filled.snapshot.elements.some((e) => e.name === 'Date')).toBe(false);
  });

  it('value equals and contains read the date as YYYY-MM-DD', () => {
    expect(result({ kind: 'value', targetName: 'Date', equals: '2026-12-01' }).holds).toBe(true);
    expect(result({ kind: 'value', targetName: 'Date', contains: '-' }).holds).toBe(true); // the skill's own example
    expect(result({ kind: 'value', targetName: 'Date', equals: '2026-12-02' })).toMatchObject({ holds: false, actual: expect.stringContaining('2026-12-01') });
  });

  it('a date-time reads as YYYY-MM-DDTHH:MM in 24 hours, and an empty field says it is empty', () => {
    const starts = result({ kind: 'value', targetName: 'Starts', equals: '2027-07-15T18:05' }, filled);
    expect(starts.holds, starts.actual).toBe(true);
    expect(result({ kind: 'value', targetName: 'Starts', equals: '2027-07-15T06:05' }).holds).toBe(false); // 06:05 AM is not 06:05 PM
    const time = result({ kind: 'value', targetName: 'Time', equals: '12:00' }, empty);
    expect(time.holds).toBe(false);
    expect(time.actual).toMatch(/empty|not set/);
    expect(time.actual).not.toMatch(/was not found/);
  });

  it('element conditions see a date field: present, absent, enabled', () => {
    expect(result({ kind: 'element', targetName: 'Date', state: 'present' }).holds).toBe(true);
    expect(result({ kind: 'element', targetName: 'Date', state: 'absent' }).holds).toBe(false);
    expect(result({ kind: 'element', targetName: 'Nope', state: 'absent' }).holds).toBe(true);
    expect(result({ kind: 'element', targetName: 'Date', state: 'enabled' }).holds).toBe(true);
    expect(result({ kind: 'element', targetName: 'Date', state: 'checked' })).toMatchObject({ holds: false, actual: expect.stringMatching(/date field/) });
  });

  it('a name that is neither an element nor a date field still says so, and lists the date fields', () => {
    const r = result({ kind: 'value', targetName: 'When', equals: 'x' });
    expect(r.holds).toBe(false);
    expect(r.actual).toMatch(/When/);
  });
});

describe('the screen names date fields', () => {
  const view = buildScreenView(filled, { width: 393, height: 852 });

  it('shows one line per date field, with its value, and folds its segment spinbuttons into it', () => {
    const line = (role: string, name: string) => view.elements.find((e) => e.role === role && e.name === name);
    expect(line('date', 'Date')).toMatchObject({ identity: expect.stringMatching(/^date "Date"/), value: '2026-12-01' });
    expect(line('datetime', 'Starts')).toMatchObject({ value: '2027-07-15T18:05' });
    expect(line('time', 'Time')).toBeDefined();
    expect(view.elements.some((e) => e.role === 'spinbutton')).toBe(false);
  });

  it('shows an empty field without a value', () => {
    const e = buildScreenView(empty, { width: 393, height: 852 }).elements.find((x) => x.role === 'time' && x.name === 'Time');
    expect(e).toBeDefined();
    expect(e!.value).toBeUndefined();
  });
});

// The content of a text field or a rich-text editor is its value, not page text, so a text condition cannot see it unless it is
// told to look in fields. The recorded misc page has an unnamed-looking multi-line field; this one adds an editor with no name.
describe('text conditions that look in fields', () => {
  const url = 'https://staging.example.test/studies/0f8fad5b-d9cb-469f-a165-70867728950e/edit';
  const editor = (name: string | undefined, value: string): PageState['snapshot']['elements'][number] => ({ ref: '@e2', role: 'textbox', ...(name !== undefined ? { name } : {}), value, region: [{ role: 'main' }] });
  const state = (...els: PageState['snapshot']['elements']): PageState => ({
    url, route: abstractRoute(url), takenAt: 'now',
    snapshot: { url, sig: 's', elements: [{ ref: '@e1', role: 'textbox', name: 'Title', value: 'Chapter title' }, ...els, { ref: '@e9', role: 'textbox', name: 'Password', value: '[hidden]' }], text: [{ text: 'Plain text outside.', region: [{ role: 'main' }] }] },
  });
  const page = state(editor(undefined, 'Chapter 3 and 4\n\nTwelve stones were taken from the river.'));

  it('does not see a field value by default: page text is page text', () => {
    expect(evaluateCondition({ kind: 'textLoose', anyOf: ['twelve stones'] }, { state: page }).holds).toBe(false);
    expect(evaluateCondition({ kind: 'text', contains: 'Twelve stones' }, { state: page }).holds).toBe(false);
  });

  it('sees the content of an editor, named or not, with inFields', () => {
    expect(evaluateCondition({ kind: 'textLoose', anyOf: ['twelve stones'], inFields: true }, { state: page }).holds).toBe(true);
    expect(evaluateCondition({ kind: 'text', contains: 'Twelve stones were taken', inFields: true }, { state: page }).holds).toBe(true);
    expect(evaluateCondition({ kind: 'textLoose', allOf: ['Chapter 3 and 4', 'river'], inFields: true }, { state: state(editor('Study editor', 'Chapter 3 and 4\n\nthe river')) }).holds).toBe(true);
    const miss = evaluateCondition({ kind: 'textLoose', anyOf: ['Rahab'], inFields: true }, { state: page });
    expect(miss.holds).toBe(false);
    expect(miss.expected).toMatch(/fields/); // the words say it also looked in fields
  });

  it('with inFields, gone and noneOf also look in fields; a secret field is never read', () => {
    expect(evaluateCondition({ kind: 'text', contains: 'Chapter title', gone: true, inFields: true }, { state: page }).holds).toBe(false); // the Title still holds it
    expect(evaluateCondition({ kind: 'text', contains: 'Chapter title', gone: true }, { state: page }).holds).toBe(true);
    expect(evaluateCondition({ kind: 'textLoose', noneOf: ['[hidden]'], inFields: true }, { state: page }).holds).toBe(true);
  });
});
