import { describe, it, expect } from 'vitest';
import type { A11ySnapshot } from '../core/driver.js';
import type { Condition } from '../control/types.js';
import type { PageState } from './types.js';
import { abstractRoute } from '../abstraction/route-pattern.js';
import { evaluateCondition, globMatches, routeMatches } from './conditions.js';
import { describeCondition, skipReason } from './describe-condition.js';
import { evaluateLoose, normalizeLoose } from './loose-text.js';
import { pollUntil } from './wait.js';
import { engine } from './test-kit.js';

const MAIN = [{ role: 'main' }];

function page(over: Partial<A11ySnapshot> = {}, url = 'https://staging.example.test/groups/0f8fad5b-d9cb-469f-a165-70867728950e/meetings?x=1'): PageState {
  const snapshot: A11ySnapshot = {
    url, sig: 's', elements: [
      { ref: '@e1', role: 'button', name: 'Save', region: MAIN, states: ['disabled'] },
      { ref: '@e2', role: 'textbox', name: 'Title', region: MAIN, value: 'Chapter 3-4' },
      { ref: '@e3', role: 'combobox', name: 'Cadence', region: MAIN, value: 'Weekly', options: [{ label: 'Weekly', selected: true }, { label: 'Biweekly', selected: false }] },
      { ref: '@e4', role: 'checkbox', name: 'Remind me', region: MAIN, states: ['checked'] },
      { ref: '@e5', role: 'button', name: 'Details', region: MAIN, states: ['expanded'] },
      { ref: '@e6', role: 'textbox', name: 'Password', region: MAIN, value: 'hunter2' },
    ],
    text: [
      { text: 'Oops! That date/time overlaps another meeting.', region: MAIN },
      { text: 'Welcome to the group', region: [] },
    ],
    ...over,
  };
  return { url, route: abstractRoute(url), snapshot, takenAt: 'now' };
}

const holds = (c: Condition, state = page(), extras: { observation?: Parameters<typeof evaluateCondition>[1]['observation']; ran?: string[] } = {}): boolean =>
  evaluateCondition(c, { state, observation: extras.observation, ranSteps: extras.ran ? new Set(extras.ran) : undefined }).holds;

describe('conditions', () => {
  it('url, text, textLoose, element, dialog, value, request and stepRan conditions each hold and fail', () => {
    // url
    expect(holds({ kind: 'url', is: '/groups/0f8fad5b-d9cb-469f-a165-70867728950e/meetings' })).toBe(true);
    expect(holds({ kind: 'url', is: '/groups' })).toBe(false);
    expect(holds({ kind: 'url', pattern: '/groups/:id/meetings' })).toBe(true);
    expect(holds({ kind: 'url', pattern: '/groups/:id/members' })).toBe(false);
    expect(holds({ kind: 'url', contains: 'x=1' })).toBe(true);
    expect(holds({ kind: 'url', contains: 'y=2' })).toBe(false);
    expect(holds({ kind: 'url', is: 'https://staging.example.test/groups/0f8fad5b-d9cb-469f-a165-70867728950e/meetings' })).toBe(true);

    // text, with a region and gone
    expect(holds({ kind: 'text', contains: 'overlaps another meeting' })).toBe(true);
    expect(holds({ kind: 'text', contains: 'overlaps', region: MAIN })).toBe(true);
    expect(holds({ kind: 'text', contains: 'overlaps', region: [] })).toBe(false); // that line is inside main
    expect(holds({ kind: 'text', contains: 'Welcome', region: [] })).toBe(true);
    expect(holds({ kind: 'text', contains: 'Saved' })).toBe(false);
    expect(holds({ kind: 'text', contains: 'Saved', gone: true })).toBe(true);
    expect(holds({ kind: 'text', contains: 'Welcome', gone: true })).toBe(false);
    expect(holds({ kind: 'text', contains: 'Save' })).toBe(true); // an element name counts too

    // textLoose
    expect(holds({ kind: 'textLoose', allOf: ['DATE/TIME overlaps'], noneOf: ['saved'] })).toBe(true);
    expect(holds({ kind: 'textLoose', allOf: ['saved'] })).toBe(false);
    expect(holds({ kind: 'textLoose', anyOf: ['nope', 'welcome to'], minWords: 8 })).toBe(true);
    expect(holds({ kind: 'textLoose', minWords: 500 })).toBe(false);

    // element
    expect(holds({ kind: 'element', targetName: 'Save', state: 'present' })).toBe(true);
    expect(holds({ kind: 'element', targetName: 'Save', state: 'disabled' })).toBe(true);
    expect(holds({ kind: 'element', targetName: 'Save', state: 'enabled' })).toBe(false);
    expect(holds({ kind: 'element', targetName: 'Remind me', state: 'checked' })).toBe(true);
    expect(holds({ kind: 'element', targetName: 'Remind me', state: 'unchecked' })).toBe(false);
    expect(holds({ kind: 'element', targetName: 'Details', state: 'expanded' })).toBe(true);
    expect(holds({ kind: 'element', targetName: 'Details', state: 'collapsed' })).toBe(false);
    expect(holds({ kind: 'element', targetName: 'Nope', state: 'absent' })).toBe(true);
    expect(holds({ kind: 'element', targetName: 'Save', state: 'absent' })).toBe(false);
    expect(holds({ kind: 'element', targetName: 'Nope', state: 'present' })).toBe(false);

    // dialog
    const withDialog = page({ dialogs: [{ role: 'dialog', name: 'Plan a study' }] });
    expect(holds({ kind: 'dialog', state: 'open' }, withDialog)).toBe(true);
    expect(holds({ kind: 'dialog', name: 'Plan a study', state: 'open' }, withDialog)).toBe(true);
    expect(holds({ kind: 'dialog', name: 'Other', state: 'open' }, withDialog)).toBe(false);
    expect(holds({ kind: 'dialog', state: 'closed' }, withDialog)).toBe(false);
    expect(holds({ kind: 'dialog', state: 'closed' })).toBe(true);

    // value
    expect(holds({ kind: 'value', targetName: 'Title', equals: 'Chapter 3-4' })).toBe(true);
    expect(holds({ kind: 'value', targetName: 'Title', equals: 'Chapter' })).toBe(false);
    expect(holds({ kind: 'value', targetName: 'Title', contains: 'Chapter' })).toBe(true);
    expect(holds({ kind: 'value', targetName: 'Cadence', equals: 'Weekly' })).toBe(true);

    // request
    const obs = { console: [], network: [
      { method: 'POST', url: '/api/trpc/groups.create', status: 200, startMs: 0, failed: false },
      { method: 'POST', url: '/api/trpc/meetings.create', status: 500, startMs: 1, failed: true },
    ] };
    expect(holds({ kind: 'request', method: 'post', path: '/api/trpc/groups.*', outcome: 'ok' }, page(), { observation: obs })).toBe(true);
    expect(holds({ kind: 'request', path: '/api/trpc/meetings.*', outcome: 'ok' }, page(), { observation: obs })).toBe(false);
    expect(holds({ kind: 'request', path: '/api/trpc/meetings.*', outcome: 'failed' }, page(), { observation: obs })).toBe(true);
    expect(holds({ kind: 'request', path: '/api/other', outcome: 'none' }, page(), { observation: obs })).toBe(true);
    expect(holds({ kind: 'request', path: '/api/trpc/groups.*', outcome: 'none' }, page(), { observation: obs })).toBe(false);
    // no observation: it cannot be answered, and says so
    expect(evaluateCondition({ kind: 'request', path: '/x', outcome: 'ok' }, { state: page() })).toMatchObject({ holds: false, notApplicable: true });

    // stepRan
    expect(holds({ kind: 'stepRan', stepId: 's1' }, page(), { ran: ['s1'] })).toBe(true);
    expect(holds({ kind: 'stepRan', stepId: 's2' }, page(), { ran: ['s1'] })).toBe(false);
    expect(holds({ kind: 'stepRan', stepId: 's2', ran: false }, page(), { ran: ['s1'] })).toBe(true);

    // any
    expect(holds({ kind: 'any', of: [{ kind: 'text', contains: 'nope' }, { kind: 'text', contains: 'Welcome' }] })).toBe(true);
    expect(holds({ kind: 'any', of: [{ kind: 'text', contains: 'nope' }, { kind: 'text', contains: 'nada' }] })).toBe(false);
  });

  it('a value condition on a sensitive field never reads it', () => {
    const r = evaluateCondition({ kind: 'value', targetName: 'Password', equals: 'hunter2' }, { state: page() });
    expect(r.holds).toBe(false);
    expect(r.actual).toContain('[hidden]');
    expect(JSON.stringify(r)).not.toContain('hunter2');
  });

  it('an ambiguous element does not count as absent', () => {
    const two = page({ elements: [{ ref: '@e1', role: 'button', name: 'Save', region: [{ role: 'banner' }] }, { ref: '@e2', role: 'button', name: 'Save', region: [{ role: 'main' }] }] });
    expect(holds({ kind: 'element', targetName: 'Save', state: 'absent' }, two)).toBe(false);
    expect(holds({ kind: 'element', targetName: 'Save', state: 'present' }, two)).toBe(false); // does not resolve to one
    expect(holds({ kind: 'element', targetName: 'Save', locator: { region: [{ role: 'main' }] }, state: 'present' }, two)).toBe(true);
    expect(holds({ kind: 'element', targetName: 'Save', locator: { region: [{ role: 'footer' }] }, state: 'absent' }, two)).toBe(true);
  });

  it('describes conditions in plain words', () => {
    expect(describeCondition({ kind: 'text', contains: 'Saved' })).toBe('The page shows "Saved"');
    expect(describeCondition({ kind: 'text', contains: 'Saved', gone: true })).toBe('"Saved" is no longer shown');
    expect(describeCondition({ kind: 'dialog', state: 'open' })).toBe('A dialog is open');
    expect(describeCondition({ kind: 'element', targetName: 'Save', state: 'enabled' })).toBe('"Save" is enabled');
    expect(describeCondition({ kind: 'any', of: [{ kind: 'url', is: '/a' }, { kind: 'url', contains: 'b' }] })).toBe('Any of: the address is /a; the address contains "b"');
    expect(skipReason({ kind: 'dialog', state: 'open' })).toBe('condition not met: a dialog is open');
  });

  it('route patterns and globs', () => {
    expect(routeMatches('/groups/:id/meetings', '/groups/abc/meetings')).toBe(true);
    expect(routeMatches('/groups/:id/meetings', '/groups/abc/meetings/')).toBe(true);
    expect(routeMatches('/groups/:id', '/groups/abc/meetings')).toBe(false);
    expect(globMatches('/api/*', '/api/groups')).toBe(true);
    expect(globMatches('/api/*', '/api/groups/1')).toBe(false);
    expect(globMatches('/api/**', '/api/groups/1')).toBe(true);
  });
});

describe('textLoose', () => {
  it('textLoose normalizes case, whitespace and punctuation deterministically', () => {
    expect(normalizeLoose('  “Plan”   the NEXT study — Chapter 3–4!  ')).toBe('plan the next study chapter 3-4'); // a lone dash is punctuation and drops out; the en dash inside 3–4 folds to a hyphen
    expect(normalizeLoose("It’s fine,\n\tisn't it?")).toBe("it's fine isn't it");
    expect(normalizeLoose('Ｈello  Wörld')).toBe('hello wörld'); // NFKC folds the full-width H
    const lines = ['Here is a plan for “Chapter 3-4”.', 'Day 1: read the passage!'];
    const a = evaluateLoose({ allOf: ['chapter 3-4', 'DAY 1'], noneOf: ['error'], minWords: 10 }, lines);
    const b = evaluateLoose({ allOf: ['chapter 3-4', 'DAY 1'], noneOf: ['error'], minWords: 10 }, lines);
    expect(a).toEqual(b);
    expect(a.holds).toBe(true);
    // whole words in order and adjacent: "ua 3-4" is not a phrase of this text, "plan for chapter" is, "plan chapter" is not
    expect(evaluateLoose({ allOf: ['ua 3-4'] }, lines).holds).toBe(false);
    expect(evaluateLoose({ allOf: ['plan for chapter'] }, lines).holds).toBe(true);
    expect(evaluateLoose({ allOf: ['plan chapter'] }, lines).holds).toBe(false);
    expect(evaluateLoose({ anyOf: ['x', 'passage'] }, lines).holds).toBe(true);
    expect(evaluateLoose({ noneOf: ['passage'] }, lines)).toMatchObject({ holds: false });
    expect(evaluateLoose({ allOf: ['...'] }, lines).holds).toBe(false); // a phrase with no words matches nothing
  });
});

describe('wait', () => {
  const now = () => Date.now();
  const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

  it('wait polls until the condition holds and fails at its timeout', async () => {
    let reads = 0;
    const read = async (): Promise<PageState> => page(reads++ >= 3 ? { text: [{ text: 'Saved', region: MAIN }] } : { text: [] });
    const test = (s: PageState) => evaluateCondition({ kind: 'text', contains: 'Saved' }, { state: s });
    const ok = await pollUntil({ read, test, timeoutMs: 2000, deadline: Date.now() + 5000, pollMs: 1, now, sleep });
    expect(ok).toMatchObject({ holds: true, timedOut: false });
    expect(ok.polls).toBe(4);

    const never = await pollUntil({ read: async () => page({ text: [] }), test, timeoutMs: 40, deadline: Date.now() + 5000, pollMs: 5, now, sleep });
    expect(never).toMatchObject({ holds: false, timedOut: true });
    expect(never.polls).toBeGreaterThan(1);
    expect(never.waitedMs).toBeGreaterThanOrEqual(35);
  });

  it('the absolute deadline caps a longer wait, and a signal cancels it', async () => {
    const test = (s: PageState) => evaluateCondition({ kind: 'text', contains: 'Saved' }, { state: s });
    const capped = await pollUntil({ read: async () => page({ text: [] }), test, timeoutMs: 60_000, deadline: Date.now() + 30, pollMs: 5, now, sleep });
    expect(capped.timedOut).toBe(true);
    expect(capped.waitedMs).toBeLessThan(500);
    const ac = new AbortController();
    ac.abort();
    const cancelled = await pollUntil({ read: async () => page({ text: [] }), test, timeoutMs: 60_000, deadline: Date.now() + 60_000, pollMs: 5, now, sleep, signal: ac.signal });
    expect(cancelled).toMatchObject({ holds: false, cancelled: true });
  });

  it('the engine evaluates a story on one state', () => {
    const e = engine();
    const out = e.evaluate([{ kind: 'text', contains: 'Welcome' }, { kind: 'text', contains: 'Saved', id: 'saved', label: 'It is saved' }], page());
    expect(out.map((o) => [o.id, o.status, o.label])).toEqual([
      ['step:check-1', 'pass', 'The page shows "Welcome"'],
      ['step:saved', 'fail', 'It is saved'],
    ]);
  });
});
