import { describe, it, expect } from 'vitest';
import { FixtureDriver, type BrowserDriver, type DateField, type FixtureSpec } from '../../core/driver.js';
import { withSettleOnNavigate } from './settle.js';
import { withSemanticSig } from './semantic-sig.js';
import { withOriginGuard } from '../../screens/origin-guard.js';

const ORIGIN = 'https://staging.example.com';
const field: DateField = { name: 'Date', kind: 'date', region: [], segments: [{ ref: '@e1', unit: 'month', value: '' }, { ref: '@e2', unit: 'day', value: '' }, { ref: '@e3', unit: 'year', value: '' }] };

const spec: FixtureSpec = {
  start: 'a',
  states: [{ sig: 'a', url: `${ORIGIN}/`, elements: [{ ref: '@e1', role: 'spinbutton', name: 'Month' }], dateFields: [field], text: [{ text: 'Hello', region: [] }], dialogs: [{ role: 'dialog' }] }],
  transitions: [],
};

/** A driver that records the three live-authoring calls (a FixtureDriver for the rest). */
function recording() {
  const inner = new FixtureDriver(spec);
  const calls: string[] = [];
  const driver: BrowserDriver = {
    open: (u) => inner.open(u),
    applyAuth: (s) => inner.applyAuth(s),
    snapshot: () => inner.snapshot(),
    dispatch: (e) => inner.dispatch(e),
    close: () => inner.close(),
    setDevice: async (d) => { calls.push(`setDevice:${JSON.stringify(d)}`); return { width: 393, height: 852, scale: 3, mobile: true }; },
    setDateField: async (f, v) => { calls.push(`setDateField:${f.name}:${v}`); },
    blockRoutes: async (g) => { calls.push(`blockRoutes:${g.join(',')}`); return { applied: true }; },
  };
  return { driver, calls };
}

describe('driver wrappers', () => {
  const wrappers: Array<[string, (d: BrowserDriver) => BrowserDriver]> = [
    ['withSettleOnNavigate', (d) => withSettleOnNavigate(d)],
    ['withSemanticSig', (d) => withSemanticSig(d, { role: 'leader' })],
    ['withOriginGuard', (d) => withOriginGuard(d, [ORIGIN], ORIGIN)],
    ['all three, stacked as live-run builds them', (d) => withOriginGuard(withSemanticSig(withSettleOnNavigate(d), { role: 'leader' }), [ORIGIN], ORIGIN)],
  ];

  it.each(wrappers)('withSettleOnNavigate, withSemanticSig and withOriginGuard forward setDevice, setDateField and blockRoutes (%s)', async (_n, wrap) => {
    const { driver, calls } = recording();
    const wrapped = wrap(driver);
    expect(await wrapped.setDevice!('iPhone 15')).toEqual({ width: 393, height: 852, scale: 3, mobile: true });
    await wrapped.setDateField!(field, '2026-12-01');
    expect(await wrapped.blockRoutes!(['/api/billing/*'])).toEqual({ applied: true });
    expect(calls).toEqual(['setDevice:"iPhone 15"', 'setDateField:Date:2026-12-01', 'blockRoutes:/api/billing/*']);
  });

  it.each(wrappers)('leaves the capabilities absent when the inner driver has none (%s)', (_n, wrap) => {
    const bare: BrowserDriver = { open: async () => {}, applyAuth: async () => {}, snapshot: async () => ({ url: ORIGIN, sig: 's', elements: [] }), dispatch: async () => {}, close: async () => {} };
    const wrapped = wrap(bare);
    expect(wrapped.setDevice).toBeUndefined();
    expect(wrapped.setDateField).toBeUndefined();
    expect(wrapped.blockRoutes).toBeUndefined();
  });

  it.each(wrappers)('keeps text, dialogs and date fields in the snapshot (%s)', async (_n, wrap) => {
    const snap = await wrap(new FixtureDriver(spec)).snapshot();
    expect(snap.text).toEqual([{ text: 'Hello', region: [] }]);
    expect(snap.dialogs).toEqual([{ role: 'dialog' }]);
    expect(snap.dateFields).toHaveLength(1);
  });

  it('the live-authoring capabilities work end to end through the wrappers on the real FixtureDriver', async () => {
    const raw = new FixtureDriver(spec);
    const wrapped = withOriginGuard(withSemanticSig(withSettleOnNavigate(raw), { role: 'leader' }), [ORIGIN], ORIGIN);
    await wrapped.setDevice!({ width: 360, height: 640, scale: 2 });
    await wrapped.blockRoutes!(['/api/x/*']);
    const live = (await wrapped.snapshot()).dateFields![0]!;
    await wrapped.setDateField!(live, '2026-12-01');
    expect((await wrapped.snapshot()).dateFields![0]!.segments.map((s) => s.value)).toEqual(['12', '01', '2026']);
    expect(raw.deviceCalls).toEqual([{ width: 360, height: 640, scale: 2 }]);
    expect(raw.blockedRouteCalls).toEqual([['/api/x/*']]);
  });
});

describe('driver wrappers and the escape-hatch capabilities', () => {
  const stacked = (d: BrowserDriver) => withOriginGuard(withSemanticSig(withSettleOnNavigate(d), { role: 'leader' }), [ORIGIN], ORIGIN);

  it('forward evalScript, raw, inspect, readNetwork, readConsole, readStorage and setEmulation through every layer', async () => {
    const raw = new FixtureDriver(spec);
    raw.scripted.set('1+1', 2);
    raw.scripted.set('get title', { title: 'T' });
    raw.scripted.set('title', 'T');
    const w = stacked(raw);
    expect((await w.evalScript!('1+1')).value).toBe(2);
    expect((await w.raw!(['get', 'title'])).value).toEqual({ title: 'T' });
    expect((await w.inspect!({ what: 'title' })).value).toBe('T');
    expect(await w.readNetwork!()).toEqual({ requests: [], total: 0 });
    expect(await w.readConsole!()).toEqual({ messages: [], errors: [] });
    expect((await w.readStorage!()).cookies).toEqual([]);
    expect(await w.setEmulation!({ colorScheme: 'dark' })).toEqual({ applied: ['colorScheme'], unsupported: [] });
    expect(raw.scriptCalls).toEqual(['1+1']);
    expect(raw.rawCalls).toEqual([['get', 'title']]);
    expect(raw.emulationCalls).toEqual([{ colorScheme: 'dark' }]);
  });

  it('the origin guard refuses a raw open outside the environment and resolves a relative one', async () => {
    const raw = new FixtureDriver(spec);
    const w = stacked(raw);
    await expect(w.raw!(['open', 'https://example.com/'])).rejects.toThrow(/outside this environment/);
    await expect(w.raw!(['open', '//evil.example/'])).rejects.toThrow(/outside this environment/);
    await expect(w.raw!(['tab', 'new', 'http://169.254.169.254/'])).rejects.toThrow(/outside this environment/);
    expect(raw.rawCalls).toEqual([]);
    await w.raw!(['open', '/groups']);
    expect(raw.rawCalls).toEqual([['open', `${ORIGIN}/groups`]]);
  });

  it('the origin guard sends the browser back when a script or raw command left the environment', async () => {
    const away: FixtureSpec = { start: 'a', states: [{ sig: 'a', url: 'https://elsewhere.example/', elements: [] }], transitions: [] };
    const opened: string[] = [];
    const inner = new FixtureDriver(away);
    const driver: BrowserDriver = { ...{ open: async (u: string) => { opened.push(u); }, applyAuth: (s) => inner.applyAuth(s), snapshot: () => inner.snapshot(), dispatch: (e) => inner.dispatch(e), close: () => inner.close() }, evalScript: (js) => inner.evalScript(js), raw: (a) => inner.raw(a) };
    const w = withOriginGuard(driver, [ORIGIN], ORIGIN);
    await expect(w.evalScript!("location.href = 'https://elsewhere.example/'")).rejects.toThrow(/left this environment/);
    await expect(w.raw!(['click', '#x'])).rejects.toThrow(); // a link check or the page check: never silently allowed
    expect(opened).toContain(ORIGIN);
    // A read-only raw command does not trigger the page check.
    opened.length = 0;
    await w.raw!(['get', 'title']);
    expect(opened).toEqual([]);
  });

  it('the settle wrapper settles after a raw command that can move the page and keeps its result when settling fails', async () => {
    let snaps = 0;
    const inner: BrowserDriver = {
      open: async () => {}, applyAuth: async () => {}, dispatch: async () => {}, close: async () => {},
      snapshot: async () => ({ url: ORIGIN, sig: `s${String(snaps++)}`, elements: [] }), // never stable
      raw: async () => ({ value: 'done', truncated: false }),
    };
    const w = withSettleOnNavigate(inner);
    expect(await w.raw!(['open', ORIGIN])).toEqual({ value: 'done', truncated: false });
    expect(snaps).toBeGreaterThan(5);
    snaps = 0;
    await w.raw!(['get', 'title']);
    expect(snaps).toBe(0);
  });

  it('the init-script, dialog, forced-close and bot-check capabilities reach the caller through every layer', async () => {
    const seen: string[] = [];
    const base = new FixtureDriver({ start: 'a', states: [{ sig: 'a', url: `${ORIGIN}/`, elements: [] }], transitions: [] });
    const inner: BrowserDriver = {
      open: (u) => base.open(u), applyAuth: (s) => base.applyAuth(s), snapshot: () => base.snapshot(), dispatch: (e) => base.dispatch(e), close: () => base.close(),
      setDialogPolicy: async (a) => { seen.push(`dialog ${JSON.stringify(a)}`); },
      verifyInitScript: async () => { seen.push('verify'); return { applied: true, version: 'v' }; },
      forceClose: async (r) => { seen.push(`force ${String(r)}`); return { how: 'killed' }; },
      detectBotCheck: async () => { seen.push('bot'); return { found: false }; },
    };
    const w = stacked(inner);
    await w.setDialogPolicy!('accept');
    expect(await w.verifyInitScript!()).toEqual({ applied: true, version: 'v' });
    expect(await w.forceClose!('cancelled_by_close')).toEqual({ how: 'killed' });
    expect(await w.detectBotCheck!()).toEqual({ found: false });
    expect(seen).toEqual(['dialog "accept"', 'verify', 'force cancelled_by_close', 'bot']);
    // A driver without them has none, so a caller can tell (the manager falls back, the executor sends nothing).
    const bare = stacked({ open: (u) => base.open(u), applyAuth: (s) => base.applyAuth(s), snapshot: () => base.snapshot(), dispatch: (e) => base.dispatch(e), close: () => base.close() });
    expect([bare.setDialogPolicy, bare.verifyInitScript, bare.forceClose, bare.detectBotCheck]).toEqual([undefined, undefined, undefined, undefined]);
  });
});
