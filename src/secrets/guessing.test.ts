import { runInNewContext } from 'node:vm';
import { describe, expect, it } from 'vitest';
import { TEXT_REFUSED } from '../contract/safety.js';
import { FixtureDriver, type A11ySnapshot, type BrowserDriver, type FixtureSpec } from '../core/driver.js';
import type { EngineEvent } from '../core/types.js';
import { AgentBrowserDriver } from '../medium/browser/agent-browser-driver.js';
import { assertAllowedArgs, originProbe, type BatchItem, type CliRunner } from '../medium/browser/cli.js';
import { PASSWORD_PROBES } from '../medium/browser/focused-field.js';
import { engine, stepCtx } from '../steps/test-kit.js';
import { secretsForJob, withNamedSecrets } from './named-secrets.js';
import { secretStoreOf } from './store.js';

// Text written in a step must not tell anyone whether it is one of this runner's saved values: not by a refusal that names one, and not by what the page shows back.

const APP = 'https://app.test';
const SHOP = 'https://shop.test';
const secrets = () => secretStoreOf({ shop_password: { value: 'Summer2026!', origins: [SHOP] }, other_product_pw: 'Tr0ub4dor&3' });

const page = (notes = ''): FixtureSpec => ({
  start: 'p',
  states: [{
    sig: 'p', url: `${APP}/notes`, text: [],
    elements: [{ ref: '@e1', role: 'textbox', name: 'Password', value: '' }, { ref: '@e2', role: 'textbox', name: 'Notes', value: notes }],
  }],
  transitions: [], results: { 'attr @e1 type': 'password' },
});

function walled(notes = '') {
  const inner = new FixtureDriver(page(notes));
  const sent: EngineEvent[] = [];
  const real = inner.dispatch.bind(inner);
  inner.dispatch = async (e) => { sent.push(e); await real(e); };
  const driver = withNamedSecrets(inner, { secrets: secrets(), allowedOrigins: () => [APP] });
  return { inner, driver, sent };
}

describe('guessing a saved value', () => {
  it('a saved value of another site in a password field, and a list of guesses in a text field, get one refusal that names nothing', async () => {
    const reasons: string[] = [];
    const steps = [
      { event: { kind: 'fill' as const, payload: 'Tr0ub4dor&3' }, targetName: 'Password' },
      { event: { kind: 'fill' as const, payload: ['password1', 'Summer2025!', 'Summer2026!', 'Winter2026!', 'Tr0ub4dor&3'].join(' | ') }, targetName: 'Notes' },
      { event: { kind: 'fill' as const, payload: 'Summer2026!' }, targetName: 'Notes' },
      { event: { kind: 'type' as const, payload: encodeURIComponent('Summer2026!') }, targetName: 'Notes' },
    ];
    for (const s of steps) {
      const { driver, sent } = walled();
      const o = await engine().execute(s, stepCtx(driver));
      expect(o.status).toBe('fail');
      expect(sent).toEqual([]);
      const text = JSON.stringify(o);
      for (const leak of ['shop_password', 'other_product_pw', 'saved', 'Summer2026', 'Tr0ub4dor', '[redacted]']) expect(text).not.toContain(leak);
      reasons.push(o.reason ?? '');
    }
    expect(new Set(reasons).size).toBe(1);
    expect(reasons[0]).toContain(TEXT_REFUSED);
  });

  it('the same refusal for text that would complete a saved value in what the field already holds', async () => {
    const { driver, sent } = walled('Summer');
    const o = await engine().execute({ event: { kind: 'type', payload: '2026!' }, targetName: 'Notes' }, stepCtx(driver));
    expect(o.status).toBe('fail');
    expect(o.reason).toContain(TEXT_REFUSED);
    expect(sent).toEqual([]);
  });

  it('the same refusal for a raw command or a script that carries one', async () => {
    for (const event of [{ kind: 'raw' as const, payload: ['fill', '@e2', 'Tr0ub4dor&3'] }, { kind: 'script' as const, payload: "document.title = 'Tr0ub4dor&3'" }]) {
      const { driver, inner, sent } = walled();
      const o = await engine().execute({ event }, stepCtx(driver));
      expect(o.status, JSON.stringify(event)).toBe('fail');
      expect(o.reason).toContain(TEXT_REFUSED);
      expect(JSON.stringify(o)).not.toContain('other_product_pw');
      expect([...sent, ...inner.rawCalls, ...inner.scriptCalls]).toEqual([]);
    }
  });

  it('text that is no saved value is typed as before', async () => {
    const { driver, sent } = walled();
    const o = await engine().execute({ event: { kind: 'fill', payload: 'password1 | Winter2026!' }, targetName: 'Notes' }, stepCtx(driver));
    // (The fixture page does not keep what was typed, so the step's own value check fails after the typing; that is not a refusal.)
    expect(o.reason ?? '').not.toContain(TEXT_REFUSED);
    expect(sent.map((e) => e.payload)).toEqual(['password1 | Winter2026!']);
  });

  it('the browser itself refuses the reviewer\'s probe: no name to ask for, and nothing typed', async () => {
    const { driver, sent } = walled();
    expect((driver as unknown as Record<string, unknown>)['savedSecretNamed']).toBeUndefined();
    await expect(driver.dispatch({ kind: 'fill', target: { ref: '@e2' }, payload: 'password1 | Summer2026!' })).rejects.toThrow(TEXT_REFUSED);
    expect(sent).toEqual([]);
    expect(JSON.stringify(await driver.snapshot())).not.toContain('[redacted]');
  });
});

describe('naming a secret the job does not list', () => {
  /** A wall for a job that lists `listed`, counting every read of the page: a refusal that reads the page first would take longer than one that does not. */
  function forJob(listed: string[]) {
    const inner = new FixtureDriver(page());
    const sent: EngineEvent[] = [];
    let reads = 0;
    const real = inner.dispatch.bind(inner);
    const snap = inner.snapshot.bind(inner);
    inner.dispatch = async (e) => { sent.push(e); await real(e); };
    inner.snapshot = async () => { reads++; return snap(); };
    const driver = withNamedSecrets(inner, { secrets: secretsForJob(secrets(), listed), allowedOrigins: () => [APP] });
    return { driver, sent, reads: () => reads };
  }
  const step = (name: string) => ({ event: { kind: 'fill' as const, payload: `{{secret.${name}}}` }, targetName: 'Password' });
  /** The outcome with what the name alone changes taken out, and the wait that is there only when it took a millisecond, so two outcomes compare whole: message, shape and every field. */
  const shapeOf = (o: unknown, name: string): string => JSON.stringify(o).split(name).join('<name>').replace(/,"readyMs":\d+/g, '').replace(/"(\w*Ms)":\d+/g, '"$1":0').replace(/"takenAt":"[^"]*"/g, '"takenAt":""');

  it('a saved secret the job does not list and one that is not saved fail the same way: same outcome, same reads, nothing typed', async () => {
    const results: Array<{ shape: string; reads: number }> = [];
    for (const name of ['other_product_pw', 'never_saved_pw']) {
      const { driver, sent, reads } = forJob(['shop_password']);
      const before = reads();
      const o = await engine().execute(step(name), stepCtx(driver));
      expect(o.status).toBe('fail');
      expect(sent).toEqual([]);
      expect(o.reason).toContain(`this job has no secret named ${name}`);
      expect(JSON.stringify(o)).not.toContain('Tr0ub4dor');
      results.push({ shape: shapeOf(o, name), reads: reads() - before });
    }
    expect(results[0]).toEqual(results[1]);
  });

  it('the wall itself answers both with one error, before it reads the page', async () => {
    const errors: string[] = [];
    for (const name of ['other_product_pw', 'never_saved_pw']) {
      const { driver, reads } = forJob([]);
      const err = await driver.dispatch({ kind: 'fill', target: { ref: '@e1' }, payload: `{{secret.${name}}}` }).then(() => undefined, (e: unknown) => e as Error);
      expect(err).toBeInstanceOf(Error);
      expect(reads()).toBe(0);
      errors.push(err!.message.split(name).join('<name>'));
    }
    expect(errors[0]).toBe(errors[1]);
  });

  it('a listed secret is typed, and a value the job does not list is still taken out of what the page shows', async () => {
    const inner = new FixtureDriver({ ...page('Tr0ub4dor&3'), states: [{ ...page('Tr0ub4dor&3').states[0]!, url: `${SHOP}/notes` }] });
    const sent: EngineEvent[] = [];
    const real = inner.dispatch.bind(inner);
    inner.dispatch = async (e) => { sent.push(e); await real(e); };
    const driver = withNamedSecrets(inner, { secrets: secretsForJob(secrets(), ['shop_password']), allowedOrigins: () => [SHOP] });
    await driver.dispatch({ kind: 'fill', target: { ref: '@e1' }, payload: '{{secret.shop_password}}' });
    expect(sent.map((e) => e.payload)).toEqual(['Summer2026!']);
    expect(JSON.stringify(await driver.snapshot())).not.toContain('Tr0ub4dor');
  });
});

describe('where a secret is typed', () => {
  /** A browser whose page moved to another site after it was last read: a read that may be up to two seconds old still says the app. */
  function moved(o: { region?: Array<{ role: string }>; unseen?: true } = {}) {
    const el = { ref: '@e1', role: 'textbox', name: 'Password', value: '', ...(o.region ? { region: o.region } : {}) };
    const old: A11ySnapshot = { url: `${APP}/sign-in`, elements: [el], text: [] } as unknown as A11ySnapshot;
    let now: A11ySnapshot = old;
    const typed: Array<{ event: EngineEvent; guard: unknown }> = [];
    const inner: BrowserDriver = {
      open: async () => {}, applyAuth: async () => {}, close: async () => {},
      dispatch: async () => { throw new Error('a secret goes through typePrivately'); },
      snapshot: async (opts) => (opts?.maxAgeMs !== undefined ? old : now),
      hideTyping: async () => (o.unseen ? undefined : 'password'),
      inspect: (async () => ({ value: 'password' })) as never,
      typePrivately: async (event, guard) => { typed.push({ event, guard }); },
    };
    const driver = withNamedSecrets(inner, { secrets: secretStoreOf({ app_password: { value: 'Summer2026!', origins: [APP] } }), allowedOrigins: () => [APP] });
    return { driver, typed, go: (url: string) => { now = { ...old, url }; } };
  }
  const fill: EngineEvent = { kind: 'fill', target: { ref: '@e1' }, payload: '{{secret.app_password}}' };

  it('reads the address afresh before typing, so a page that moved away is refused', async () => {
    const m = moved();
    m.go('https://evil.test/sign-in');
    await expect(m.driver.dispatch(fill)).rejects.toThrow(/not typed on https:\/\/evil\.test/);
    expect(m.typed).toEqual([]);
  });

  it('hands the browser the allowed origins, so it checks them again in the same command as the typing', async () => {
    const m = moved();
    await m.driver.dispatch(fill);
    expect(m.typed).toEqual([{ event: { ...fill, payload: 'Summer2026!' }, guard: { origins: [APP], inFrame: false, password: 'seen' } }]);
    const f = moved({ region: [{ role: 'iframe' }, { role: 'form' }] });
    await f.driver.dispatch(fill);
    expect(f.typed[0]!.guard).toEqual({ origins: [APP], inFrame: true, password: 'seen' });
    const c = moved({ unseen: true });
    await c.driver.dispatch(fill);
    expect(c.typed[0]!.guard).toEqual({ origins: [APP], inFrame: false, password: 'asked' });
  });

  it('a field inside a frame is refused by a browser that cannot check the frame', async () => {
    const inner = new FixtureDriver({ ...page(), states: [{ sig: 'p', url: `${APP}/x`, text: [], elements: [{ ref: '@e1', role: 'textbox', name: 'Password', value: '', region: [{ role: 'iframe' }] }] }] });
    const driver = withNamedSecrets(inner, { secrets: secretStoreOf({ app_password: { value: 'Summer2026!', origins: [APP] } }), allowedOrigins: () => [APP] });
    await expect(driver.dispatch(fill)).rejects.toThrow(/frame/);
  });
});

describe('the check in the same command as the typing', () => {
  type Win = { location: { origin: string }; parent: Win; frames: Win[]; length: number };
  const win = (origin: string, frames: Win[] = []): Win => {
    const w = { location: { origin }, frames, length: frames.length } as unknown as Win;
    w.parent = w;
    for (const f of frames) f.parent = w;
    return w;
  };
  /** A frame of another origin: reading where it is throws, as a browser does. */
  const foreign = (): Win => { const w = win('x'); Object.defineProperty(w, 'location', { get: () => { throw new Error('SecurityError'); } }); return w; };
  const runs = (w: Win, origins: string[], inFrame: boolean): boolean => {
    try { runInNewContext(originProbe(origins, inFrame), { window: w, location: w.location }); return true; } catch { return false; }
  };

  it('passes on an allowed page, and throws on any other, or where a frame cannot be read', () => {
    expect(runs(win(APP), [APP], false)).toBe(true);
    expect(runs(win('https://evil.test'), [APP], false)).toBe(false);
    expect(runs(win(APP, [win('https://evil.test')]), [APP], false)).toBe(true);
    expect(runs(win(APP, [win('https://evil.test')]), [APP], true)).toBe(false);
    expect(runs(win(APP, [foreign()]), [APP], true)).toBe(false);
    expect(runs(win(APP, [win(APP, [win(APP)])]), [APP], true)).toBe(true);
  });

  it('runs first, in one batch that stops at a failure, and nothing is typed after a refusal', async () => {
    const batches: Array<{ commands: string[][]; bail: boolean | undefined }> = [];
    let answer: BatchItem[] = [{ ok: false, error: 'Evaluation error: Error: origin' }];
    const cli = { run: async () => ({}), batch: async (commands: string[][], opts?: { bail?: boolean }) => { batches.push({ commands, bail: opts?.bail }); return answer; } } as unknown as CliRunner;
    const driver = new AgentBrowserDriver({ cli });
    const event: EngineEvent = { kind: 'fill', target: { ref: '@e1' }, payload: 'Summer2026!' };
    await expect(driver.typePrivately(event, { origins: [APP], inFrame: false })).rejects.toThrow(/moved|not typed/);
    expect(batches).toHaveLength(1);
    expect(batches[0]!.bail).toBe(true);
    expect(batches[0]!.commands[0]).toEqual(['eval', originProbe([APP], false)]);
    expect(batches[0]!.commands[1]).toEqual(['fill', '@e1', 'Summer2026!']);
    answer = [{ ok: true, data: { result: true } }, { ok: true, data: {} }];
    await driver.typePrivately(event, { origins: [APP], inFrame: false });
  });

  it('for a password, the field gets the focus and is checked in that batch too, and a refusal says so', async () => {
    const batches: string[][][] = [];
    let answer: BatchItem[] = [{ ok: true, data: {} }, { ok: true, data: {} }, { ok: false, error: 'Evaluation error' }];
    const cli = { run: async () => ({}), batch: async (commands: string[][]) => { batches.push(commands); return answer; } } as unknown as CliRunner;
    const driver = new AgentBrowserDriver({ cli });
    const type = () => driver.typePrivately({ kind: 'fill', target: { ref: '@e1' }, payload: 'Summer2026!' }, { origins: [APP], inFrame: false, password: 'seen' });
    await expect(type()).rejects.toThrow(/isn’t a password field any more/);
    expect(batches[0]).toEqual([['eval', originProbe([APP], false)], ['focus', '@e1'], ['eval', PASSWORD_PROBES.seen], ['fill', '@e1', 'Summer2026!']]);
    answer = [...answer.slice(0, 2), { ok: true, data: {} }, { ok: true, data: {} }];
    await type();
  });

  it('is the one script a browser without page script lets through, and only with plain origins in it', () => {
    expect(() => assertAllowedArgs(['eval', originProbe([APP, 'http://localhost:3000'], true)], { allowEval: false })).not.toThrow();
    for (const p of Object.values(PASSWORD_PROBES)) {
      expect(() => assertAllowedArgs(['eval', p], { allowEval: false })).not.toThrow();
      expect(() => assertAllowedArgs(['eval', `${p}; alert(1)`], { allowEval: false })).toThrow();
    }
    expect(() => assertAllowedArgs(['eval', originProbe(['x"]); alert(1); (["'], false)], { allowEval: false })).toThrow();
    expect(() => assertAllowedArgs(['eval', `${originProbe([APP], false)}; alert(1)`], { allowEval: false })).toThrow();
  });
});
