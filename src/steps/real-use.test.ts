import { afterEach, describe, expect, it } from 'vitest';
import type { StepObservation } from '../replay/scrub.js';
import { AgentBrowserError } from '../medium/browser/cli.js';
import { READ_ONLY } from '../medium/browser/request-guard.js';
import { parseSnapshot } from '../medium/browser/snapshot.js';
import { evaluateCondition } from './conditions.js';
import { scriptError } from './plain-error.js';
import { resolveText } from './templates.js';
import { engine, policy, spyDriver, stepCtx } from './test-kit.js';
import { classifyWrites, writeViolations } from './write-guard.js';
import { pageStateOf } from './util.js';

const zone = process.env['TZ'];
afterEach(() => { if (zone === undefined) delete process.env['TZ']; else process.env['TZ'] = zone; });

describe('dates in a step', () => {
  const at = (iso: string) => ({ gen: { tag: 'hk000001', now: () => new Date(iso) } });
  it('are the runner’s local dates: today is still today in a US evening', () => {
    process.env['TZ'] = 'America/Los_Angeles';
    const t = at('2026-12-29T03:30:00Z'); // 7:30 pm on December 28
    expect(resolveText('{{today}} {{gen.date:+0d}} {{gen.date:+4d}} {{gen.datetime:+1d@18:00}}', t)).toBe('2026-12-28 2026-12-28 2027-01-01 2026-12-29T18:00');
    process.env['TZ'] = 'Pacific/Auckland';
    expect(resolveText('{{today}}', t)).toBe('2026-12-29');
  });
  it('count calendar days across a clock change', () => {
    process.env['TZ'] = 'America/Los_Angeles';
    expect(resolveText('{{gen.date:+1d}}', at('2026-11-01T07:30:00Z'))).toBe('2026-11-02'); // 12:30 am, and the day has 25 hours
  });
});

describe('a fieldset’s legend', () => {
  const page = (group: string) => pageStateOf(parseSnapshot({ origin: 'x', refs: { e1: { role: 'radio', name: 'Fast' } }, snapshot: `- main\n  - ${group}\n    - Legend\n      - StaticText "Delivery options"\n    - radio "Fast" [checked=false, ref=e1]` }, 'http://x.test/'));
  it('is text the text check reads, once', () => {
    const state = page('group "Delivery options"');
    expect(evaluateCondition({ kind: 'text', contains: 'Delivery options' }, { state }).holds).toBe(true);
    expect(state.snapshot.text?.map((l) => l.text)).toEqual(['Delivery options']);
  });
});

describe('a script step that throws', () => {
  const exited = (error: string): Error => new Error(`agent-browser exited with exit code 1: ${JSON.stringify({ success: false, data: null, error })}`);
  it('is told in the script’s own words, without its stack or an address’s query', () => {
    expect(scriptError(new AgentBrowserError('Evaluation error: Error: no basket on page\n    at <anonymous>:1:7'))).toBe('the script stopped with Error: no basket on page');
    expect(scriptError(exited('Evaluation error: CartError: the "big" cart\nis empty\n    at <anonymous>:1:7'))).toBe('the script stopped with CartError: the "big" cart\nis empty');
    expect(scriptError(new AgentBrowserError('Evaluation error: Error: see https://books.test/a?ticket=1'))).toBe('the script stopped with Error: see https://books.test/a');
    for (const none of ['Uncaught', 'Uncaught (in promise)', 'Object']) expect(scriptError(new AgentBrowserError(`Evaluation error: ${none}`)), none).toContain('throw new Error');
  });
  it('and an error of the browser’s own still says nothing of the page', async () => {
    expect(scriptError(new AgentBrowserError('Aloha Leilani Evaluation error: Error: x'))).toBeUndefined();
    const reason = async (step: object, message: string): Promise<string | undefined> => {
      const { driver } = spyDriver({ start: 'a', transitions: [], states: [{ sig: 'a', url: 'http://fixture/a', elements: [{ ref: '@e1', role: 'button', name: 'Go' }] }] });
      driver.evalScript = driver.dispatch = async () => { throw new AgentBrowserError(message); };
      return (await engine().execute(step as never, stepCtx(driver))).reason;
    };
    const script = { event: { kind: 'script', payload: 'x()' } };
    expect(await reason(script, 'Evaluation error: Error: no basket\n    at <anonymous>:1:7')).toBe('step could not be performed: the script stopped with Error: no basket');
    expect(await reason(script, 'Aloha Leilani')).not.toContain('Leilani');
    expect(await reason({ event: { kind: 'click' }, targetName: 'Go' }, 'Evaluation error: Error: Aloha Leilani')).not.toContain('Leilani');
  });
});

describe('the network record of a read-only step', () => {
  const sent = (...paths: string[]): StepObservation['network'] => paths.map((p) => ({ method: 'POST', url: `http://fixture${p}`, startMs: 1, failed: false, status: 200 }));
  const POLICY = { ...policy, classify: () => 'write' as const };
  const writes = (o: Partial<StepObservation>, mode: 'none' | 'scoped' = 'none') => classifyWrites({ console: [], network: [], ...o }, mode, POLICY).writes.map((w) => w.path);
  it('a call the guard let through is no write, one for each report, and only where its address agrees', () => {
    const query = { method: 'POST', path: '/graphql' };
    expect(writes({ network: sent('/graphql'), knownReads: [query] })).toEqual([]);
    expect(writes({ network: sent('/graphql') })).toEqual(['/graphql']);
    expect(writes({ network: sent('/graphql', '/graphql'), knownReads: [query] })).toEqual(['/graphql']);
    expect(writes({ network: sent('/api/books'), knownReads: [{ method: 'POST', path: '/api/books' }] })).toEqual(['/api/books']);
    expect(writes({ network: sent('/graphql'), knownReads: [query] }, 'scoped')).toEqual(['/graphql']); // a run with writes lists them all
  });

  it('a blocked POST names the setting that lets it through, and the exact call to add', () => {
    const why = (method: string, path: string, said = READ_ONLY) => {
      const v = writeViolations(classifyWrites({ console: [], network: [], blockedWrites: [{ method, path, reason: 'read-only', why: said }] }, 'none', POLICY));
      expect(v.failed!.actual).toBe(v.unscoped!.actual);
      return v.unscoped!.actual;
    };
    expect(why('POST', '/api/search')).toContain('adds `POST /api/search` in Settings › Runs and test data › Calls that only read');
    expect(why('POST', `/api/users/${['eyJhbGciOiJIUzI1NiJ9', 'eyJzdWIiOiIxMjM0NTY3ODkwIn0', 'abcdefghijklmnop'].join('.')}/search`)).toContain('adds `POST /api/users/:id/search` in');
    for (const other of [why('DELETE', '/api/books/1'), why('POST', '/api/search', 'identity provider pages are read-only'), why('POST', `/${'a/'.repeat(150)}`)]) expect(other).not.toContain('Calls that only read');
  });
});
