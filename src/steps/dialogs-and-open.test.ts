import { describe, expect, it } from 'vitest';
import type { BlockedWrite, FixtureSpec, FixtureState, FixtureTransition } from '../core/driver.js';
import type { JourneyStep, NativeDialogRecord } from '../control/types.js';
import type { StepObservation } from '../replay/scrub.js';
import type { ReplayRequest } from '../replay/types.js';
import { engine, policy, spyDriver, stepCtx } from './test-kit.js';
import { classifyWrites, pageOpenedAt, writeViolations } from './write-guard.js';

// Native dialogs and writes on open reach the step: the executor sets the step's, session's or journey's answer for the page it acts on, the outcome
// lists what the page raised, a `nativeDialog` check reads it; and a write the page made when it opened says so, from the guard or from the network record.

const st = (sig: string, over: Partial<FixtureState> = {}): FixtureState => ({ sig, url: `http://fixture/${sig}`, elements: [], ...over });
const tr = (fromSig: string, eventKind: FixtureTransition['eventKind'], toSig: string, targetRef?: string): FixtureTransition => ({ fromSig, eventKind, toSig, ...(targetRef ? { targetRef } : {}) });
const MAIN = [{ role: 'main' }];
const click = (targetName: string, extra: Partial<JourneyStep> = {}): JourneyStep => ({ event: { kind: 'click' }, targetName, ...extra });

const CONFIRM: NativeDialogRecord = { type: 'confirm', message: 'Delete this study?', answer: 'dismiss' };
/** A page with a Delete button; after the click the page has raised the given dialogs. */
const withDialogs = (raised: NativeDialogRecord[] | undefined): FixtureSpec => ({
  start: 'a',
  states: [st('a', { elements: [{ ref: '@e1', role: 'button', name: 'Delete', region: MAIN }] }), st('b', { text: [{ text: 'Still here', region: MAIN }], ...(raised !== undefined ? { nativeDialogs: raised } : {}) })],
  transitions: [tr('a', 'click', 'b', '@e1')],
});

describe('native dialogs in a step', () => {
  it('the outcome lists what the page raised and how it was answered, and says nothing when nothing was raised', async () => {
    const d = spyDriver(withDialogs([CONFIRM]));
    const outcome = await engine().execute(click('Delete'), stepCtx(d.driver));
    expect(outcome.status).toBe('pass');
    expect(outcome.nativeDialogs).toEqual([CONFIRM]);
    const none = spyDriver(withDialogs([]));
    expect((await engine().execute(click('Delete'), stepCtx(none.driver))).nativeDialogs).toBeUndefined();
    const unknown = spyDriver(withDialogs(undefined));
    expect((await engine().execute(click('Delete'), stepCtx(unknown.driver))).nativeDialogs).toBeUndefined();
  });

  it('a nativeDialog check holds when the page raised that dialog, and fails (naming it) when it was not asked for or not raised', async () => {
    // A page is left after its click, so each step gets a page of its own.
    const run = (raised: NativeDialogRecord[], checks: NonNullable<JourneyStep['checks']>) => engine().execute(click('Delete', { checks }), stepCtx(spyDriver(withDialogs(raised)).driver));
    expect((await run([CONFIRM], [{ kind: 'nativeDialog', type: 'confirm', contains: 'Delete this' }])).status).toBe('pass');
    const b = await run([], [{ kind: 'nativeDialog', type: 'confirm' }]);
    expect(b.status).toBe('fail');
    expect(b.reason).toContain('no native dialog was raised');
    // `seen: false` is how a journey asserts that nothing interrupted the page.
    expect((await run([], [{ kind: 'nativeDialog', seen: false }])).status).toBe('pass');
    const d = await run([CONFIRM], [{ kind: 'nativeDialog', seen: false }]);
    expect(d.status).toBe('fail');
    expect(d.reason).toContain('confirm "Delete this study?"');
  });

  it('a browser that cannot report its dialogs answers "not applicable", never "failed"', async () => {
    const d = spyDriver(withDialogs(undefined));
    const outcome = await engine().execute(click('Delete', { checks: [{ kind: 'nativeDialog', seen: false }] }), stepCtx(d.driver));
    expect(outcome.checks.find((c) => c.kind === 'nativeDialog')?.status).toBe('not-applicable');
  });

  it('sets the step\'s own answer before it acts, and puts the session\'s back after it', async () => {
    const d = spyDriver(withDialogs([]));
    await engine().execute(click('Delete', { dialog: 'accept' }), stepCtx(d.driver));
    expect(d.driver.dialogPolicyCalls).toEqual(['accept', undefined]);
    const s = spyDriver(withDialogs([]));
    await engine().execute(click('Delete', { dialog: { accept: true, text: 'Ruth' } }), stepCtx(s.driver, { dialogPolicy: 'accept' }));
    expect(s.driver.dialogPolicyCalls).toEqual([{ accept: true, text: 'Ruth' }, 'accept']);
  });

  it('a step with no answer of its own sends nothing when the session has none (the shim\'s default costs no command), and the session\'s is sent once and left', async () => {
    const plain = spyDriver(withDialogs([]));
    await engine().execute(click('Delete'), stepCtx(plain.driver));
    expect(plain.driver.dialogPolicyCalls).toEqual([]);
    const session = spyDriver(withDialogs([]));
    await engine().execute(click('Delete'), stepCtx(session.driver, { dialogPolicy: 'accept' }));
    expect(session.driver.dialogPolicyCalls).toEqual(['accept']);
  });

  it('a step that is not performed (its target is not there) sets no answer', async () => {
    const d = spyDriver(withDialogs([]));
    const outcome = await engine().execute({ event: { kind: 'click' }, targetName: 'No such button', dialog: 'accept', guards: { actionTimeoutMs: 0 } } as JourneyStep, stepCtx(d.driver));
    expect(outcome.status).toBe('fail');
    expect(d.driver.dialogPolicyCalls).toEqual([]);
  });

  it('a driver that cannot set an answer is not an error: the step runs, and the page\'s dialog is dismissed as it always is', async () => {
    const d = spyDriver(withDialogs([]));
    (d.driver as unknown as { setDialogPolicy?: unknown }).setDialogPolicy = undefined;
    expect((await engine().execute(click('Delete', { dialog: 'accept' }), stepCtx(d.driver))).status).toBe('pass');
  });

  it('an answer that could not be set is a warning on the step, and the step still runs', async () => {
    const d = spyDriver(withDialogs([]));
    d.driver.setDialogPolicy = async () => { throw new Error('eval failed'); };
    const outcome = await engine().execute(click('Delete', { dialog: 'accept' }), stepCtx(d.driver));
    expect(outcome.status).toBe('pass');
    expect(outcome.warnings?.[0]).toContain('dialog answer could not be set');
  });
});

describe('a write the page made when it opened', () => {
  const READ_ONLY_OPEN: BlockedWrite = { method: 'POST', path: '/api/projects', reason: 'read-only', why: 'this browser is read-only', onOpen: true };
  const CLICKED: BlockedWrite = { method: 'POST', path: '/api/projects', reason: 'read-only', why: 'this browser is read-only' };
  const newStudy = (blocked: BlockedWrite[]): FixtureSpec => ({
    start: 'a',
    states: [st('a', { elements: [{ ref: '@e1', role: 'button', name: 'New study', region: MAIN }] }), st('b', { text: [{ text: 'We could not make that', region: MAIN }], blockedWrites: blocked })],
    transitions: [tr('a', 'click', 'b', '@e1')],
  });

  it('a refused write on open fails the step, names the call and says it was made when the page opened', async () => {
    const d = spyDriver(newStudy([READ_ONLY_OPEN]));
    const outcome = await engine().execute(click('New study'), stepCtx(d.driver, { writePolicy: policy }));
    expect(outcome.status).toBe('fail');
    expect(outcome.writes).toEqual([{ method: 'POST', path: '/api/projects', class: 'unscoped', blocked: true, why: 'this browser is read-only', onOpen: true }]);
    expect(outcome.reason).toContain('POST /api/projects');
    expect(outcome.reason).toContain('the page made this call when it opened, before any action on it');
    expect(outcome.checks.map((c) => `${c.id}:${c.status}`)).toContain('guard:failed-request:fail');
  });

  it('a refused write that answers a click is not said to be on open', async () => {
    const d = spyDriver(newStudy([CLICKED]));
    const outcome = await engine().execute(click('New study'), stepCtx(d.driver, { writePolicy: policy }));
    expect(outcome.status).toBe('fail');
    expect(outcome.writes[0]!.onOpen).toBeUndefined();
    expect(outcome.reason).not.toContain('when it opened');
  });

  const req = (method: string, url: string, startMs: number, type?: string): ReplayRequest => ({ method, url, startMs, failed: false, ...(type !== undefined ? { type } : {}), status: 200 });
  const obs = (network: ReplayRequest[]): StepObservation => ({ console: [], network });
  const POLICY = { ...policy, classify: (m: string, u: string): 'read' | 'write' | 'ignore' => (/^(GET|HEAD|OPTIONS)$/i.test(m) ? 'read' : u.includes('/api/') ? 'write' : 'ignore') };

  it('for a browser with no guard, a write that came after the request that opened the page is on open; one that came before is the click\'s own', () => {
    const page = { before: 'https://x.test/studies', after: 'https://x.test/studies/new' };
    const opened = classifyWrites(obs([req('GET', 'https://x.test/studies/new?_rsc=1abc', 10, 'fetch'), req('POST', 'https://x.test/api/trpc/projects.create', 300, 'fetch')]), 'none', POLICY, page);
    expect(opened.writes).toMatchObject([{ method: 'POST', class: 'unscoped', onOpen: true }]);
    const created = classifyWrites(obs([req('POST', 'https://x.test/api/groups', 5, 'fetch'), req('GET', 'https://x.test/groups/g1?_rsc=9', 300, 'fetch')]), 'none', POLICY, { before: 'https://x.test/groups', after: 'https://x.test/groups/g1' });
    expect(created.writes[0]!.onOpen).toBeUndefined(); // the call came first and the page moved on after it
  });

  it('a hard navigation counts by its document request, a page the step stayed on never counts, and a prefetch of another path is not the page that opened', () => {
    const doc = classifyWrites(obs([req('GET', 'https://x.test/studies/new', 0, 'document'), req('POST', 'https://x.test/api/projects', 120, 'xhr')]), 'none', POLICY, { before: 'https://x.test/studies', after: 'https://x.test/studies/new' });
    expect(doc.writes[0]).toMatchObject({ onOpen: true });
    const same = classifyWrites(obs([req('GET', 'https://x.test/studies?_rsc=1', 0, 'fetch'), req('POST', 'https://x.test/api/projects', 120, 'xhr')]), 'none', POLICY, { before: 'https://x.test/studies', after: 'https://x.test/studies?tab=2' });
    expect(same.writes[0]!.onOpen).toBeUndefined();
    const prefetch = classifyWrites(obs([req('GET', 'https://x.test/settings?_rsc=2', 0, 'fetch'), req('POST', 'https://x.test/api/projects', 120, 'xhr')]), 'none', POLICY, { before: 'https://x.test/studies', after: 'https://x.test/studies/new' });
    expect(prefetch.writes[0]!.onOpen).toBeUndefined();
    expect(pageOpenedAt([], { before: 'a', after: 'b' })).toBeUndefined();
    expect(pageOpenedAt([req('GET', 'https://x.test/b', 4, 'document')], undefined)).toBeUndefined();
  });

  it('the violation names a write on open, whether the guard stopped it or the network record shows it', () => {
    const w = classifyWrites({ console: [], network: [], blockedWrites: [READ_ONLY_OPEN] }, 'none', POLICY);
    expect(writeViolations(w).failed?.actual).toContain('the page made this call when it opened, before any action on it');
    const seen = classifyWrites(obs([req('GET', 'https://x.test/studies/new', 0, 'document'), req('POST', 'https://x.test/api/projects', 90, 'xhr')]), 'none', POLICY, { before: 'https://x.test/studies', after: 'https://x.test/studies/new' });
    expect(writeViolations(seen).unscoped?.actual).toContain('when it opened');
  });
});
