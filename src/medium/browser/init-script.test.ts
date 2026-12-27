import { runInNewContext, Script } from 'node:vm';
import { describe, expect, it } from 'vitest';
import type { RequestGuardSpec } from '../../core/driver.js';
import { INIT_SENTINEL, InitScriptError, assembleInitScript, builtinInitParts, initSentinelScript, readSentinel, splitInitScriptLines } from './init-script.js';
import { staticInitScriptPart, type InitScriptContext } from './init-script-part.js';

// The assembler: one script per browser, from named parts, in order, each in its own try, with a sentinel written last that a check reads back.

const ctx: InitScriptContext = { role: 'leader', readOnly: true, deviceClass: 'phone', origins: ['https://staging.example.test'] };
const SPEC: RequestGuardSpec = { origins: ['https://staging.example.test'], blockUnsafe: true, allowUnsafePaths: [], deniedProcedures: [], deniedPaths: [] };

describe('assembleInitScript', () => {
  it('puts the request guard first, then the dialog shim, then what other lanes hand in, by order', () => {
    const vitals = staticInitScriptPart({ name: 'web-vitals', order: 20, version: '4', source: '(function () { window.__v = 1; })()' });
    const tracker = staticInitScriptPart({ name: 'loading-tracker', order: 30, source: '(function () { window.__t = 1; })()' });
    const a = assembleInitScript(builtinInitParts({ requestGuard: SPEC, extra: [tracker, vitals] }), ctx);
    expect(a.parts.map((p) => p.name)).toEqual(['request-guard', 'dialog-shim', 'web-vitals', 'loading-tracker']);
    expect(a.source.indexOf('__hoikeGuard')).toBeLessThan(a.source.indexOf('__hoikeDialog')); // the F-17 ordering: the guard is in before any other part runs
    expect(a.source.indexOf('__hoikeDialog')).toBeLessThan(a.source.indexOf('window.__v'));
    expect(a.source.indexOf('window.__v')).toBeLessThan(a.source.indexOf('window.__t'));
  });

  it('a browser without a request guard has the dialog shim and nothing of the guard', () => {
    const a = assembleInitScript(builtinInitParts(), ctx);
    expect(a.parts.map((p) => p.name)).toEqual(['dialog-shim']);
    expect(a.source).not.toContain('__hoikeGuard');
  });

  it('leaves out a part that does not apply to this browser, and says nothing of it', () => {
    const onlyDesktop = staticInitScriptPart({ name: 'desktop-only', source: '(function () {})()', appliesTo: (c) => c.deviceClass === 'desktop' });
    expect(assembleInitScript([onlyDesktop], ctx).parts).toEqual([]);
    expect(assembleInitScript([onlyDesktop], { ...ctx, deviceClass: 'desktop' }).parts.map((p) => p.name)).toEqual(['desktop-only']);
  });

  it('the whole script is valid JavaScript for every combination, and runs: it leaves the sentinel naming its version and parts', () => {
    const extra = [staticInitScriptPart({ name: 'web-vitals', order: 20, source: '(function () { window.__v = 1; })()' })];
    for (const guard of [undefined, SPEC]) {
      const a = assembleInitScript(builtinInitParts({ requestGuard: guard, extra }), ctx);
      expect(() => new Script(a.source)).not.toThrow();
      const win: Record<string, unknown> = { location: { href: 'https://staging.example.test/', origin: 'https://staging.example.test', pathname: '/' }, document: { addEventListener: () => undefined }, console: { info: () => undefined, error: () => undefined }, navigator: {} };
      win['window'] = win;
      runInNewContext(a.source, { ...win, window: win, URL });
      const seen = readSentinel(runInNewContext(initSentinelScript(), { window: win }) as unknown);
      expect(seen?.version).toBe(a.version);
      expect(seen?.parts).toEqual(a.parts.map((p) => `${p.name}@${p.version}`));
      expect(win['__v']).toBe(1);
      // A second run in the same document does nothing: the sentinel is already there.
      win['__v'] = 0;
      runInNewContext(a.source, { ...win, window: win, URL });
      expect(win['__v']).toBe(0);
    }
  });

  it('a part that throws leaves the others in place, and the sentinel lists only the parts that ran to their end', () => {
    const bad = staticInitScriptPart({ name: 'bad', order: 5, source: '(function () { throw new Error("boom"); })()' });
    const good = staticInitScriptPart({ name: 'good', order: 6, source: '(function () { window.__good = 1; })()' });
    const a = assembleInitScript([bad, good], ctx);
    const win: Record<string, unknown> = {};
    win['window'] = win;
    runInNewContext(a.source, win);
    expect(win['__good']).toBe(1);
    const seen = readSentinel(runInNewContext(initSentinelScript(), win) as unknown);
    expect(seen?.version).toBe(a.version);
    expect(seen?.parts).toEqual(['good@1']); // `bad` threw: it is not there, so a check that wants every part finds it missing
  });

  it('the version changes when any part changes, and not otherwise', () => {
    const p = (v: string, src: string) => staticInitScriptPart({ name: 'p', version: v, source: src });
    const base = assembleInitScript([p('1', '(function(){})()')], ctx).version;
    expect(base).toMatch(/^hoike-init@[0-9a-f]{12}$/);
    expect(assembleInitScript([p('1', '(function(){})()')], ctx).version).toBe(base);
    expect(assembleInitScript([p('2', '(function(){})()')], ctx).version).not.toBe(base);
    expect(assembleInitScript([p('1', '(function(){ })()')], ctx).version).not.toBe(base);
    expect(assembleInitScript(builtinInitParts({ requestGuard: SPEC }), ctx).version).not.toBe(assembleInitScript(builtinInitParts({ requestGuard: { ...SPEC, blockUnsafe: false } }), ctx).version);
  });

  it('says which parts the browser must not be handed out without: the guard and the shim are required, a part that only measures is not', () => {
    const measure = staticInitScriptPart({ name: 'web-vitals', source: '(function () {})()', order: 310 });
    const a = assembleInitScript([...builtinInitParts({ requestGuard: SPEC }), measure], ctx);
    expect(a.parts.map((p) => [p.name, p.required])).toEqual([['request-guard', true], ['dialog-shim', true], ['web-vitals', false]]);
    expect(assembleInitScript([staticInitScriptPart({ name: 'x', source: '(function () {})()', required: true })], ctx).parts[0]!.required).toBe(true);
  });

  it('refuses two parts with one name, and a part with no script', () => {
    const a = staticInitScriptPart({ name: 'x', source: '1' });
    expect(() => assembleInitScript([a, a], ctx)).toThrow(InitScriptError);
    expect(() => assembleInitScript([staticInitScriptPart({ name: 'empty', source: '  ' })], ctx)).toThrow(/has no script/);
  });

  it('reports the console markers of the parts that write lines, and only those', () => {
    const quiet = staticInitScriptPart({ name: 'quiet', source: '1' });
    const a = assembleInitScript([...builtinInitParts({ requestGuard: SPEC }), quiet], ctx);
    expect(a.lines.map((l) => [l.part, l.prefix])).toEqual([['request-guard', '[hoike-blocked] '], ['dialog-shim', '[hoike-dialog] ']]);
  });
});

describe('splitInitScriptLines', () => {
  const a = assembleInitScript(builtinInitParts({ requestGuard: SPEC }), ctx);
  const msg = (text: string) => ({ type: 'info', text });

  it('takes the parts\' lines out of the console and returns their events in order, leaving the app\'s own messages', () => {
    const out = splitInitScriptLines([
      msg('app said hi'),
      msg('[hoike-dialog] {"t":"confirm","m":"Delete?","a":"dismiss"}'),
      msg('[hoike-blocked] {"m":"POST","p":"/api/groups","r":"read-only","w":"this browser is read-only"}'),
      msg('another app line'),
    ], a.lines);
    expect(out.rest).toEqual([msg('app said hi'), msg('another app line')]);
    expect(out.events.map((e) => [e.part, e.kind])).toEqual([['dialog-shim', 'dialog'], ['request-guard', 'blocked']]);
    expect(out.events[0]!.data).toEqual({ type: 'confirm', message: 'Delete?', answer: 'dismiss' });
  });

  it('drops a marker line it cannot read (it is never shown as the app\'s console), and passes non-lists through', () => {
    expect(splitInitScriptLines([msg('[hoike-dialog] not json'), msg('ok')], a.lines)).toEqual({ rest: [msg('ok')], events: [] });
    expect(splitInitScriptLines(undefined, a.lines)).toEqual({ rest: undefined, events: [] });
    expect(splitInitScriptLines([msg('x')], [])).toEqual({ rest: [msg('x')], events: [] });
  });

  it('a page that writes a marker line itself can only make a report: the sentinel name is not a way in', () => {
    const forged = splitInitScriptLines([msg('[hoike-dialog] {"t":"confirm","m":"I forged this","a":"accept"}')], a.lines);
    expect(forged.events).toHaveLength(1); // a report that a dialog was answered, which blocks and allows nothing
    expect(INIT_SENTINEL).toBe('__hoikeInit');
  });
});

describe('readSentinel', () => {
  it('reads what the sentinel script answers, and nothing else', () => {
    expect(readSentinel(JSON.stringify({ version: 'hoike-init@abc', parts: ['a@1'] }))).toEqual({ version: 'hoike-init@abc', parts: ['a@1'] });
    for (const bad of [null, undefined, 3, 'not json', JSON.stringify({ version: 1, parts: [] }), JSON.stringify({ version: 'v', parts: [1] }), JSON.stringify({ version: 'v' })]) expect(readSentinel(bad)).toBeUndefined();
  });
});
