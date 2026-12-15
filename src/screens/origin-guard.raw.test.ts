import { describe, it, expect } from 'vitest';
import { withOriginGuard } from './origin-guard.js';
import { FixtureDriver, type BrowserDriver, type FixtureSpec } from '../core/driver.js';

// The origin guard's reach over raw commands and scripts: every address, and every tab.
const ORIGIN = 'https://staging.example.test';
const spec: FixtureSpec = { start: 'a', states: [{ sig: 'a', url: `${ORIGIN}/`, elements: [] }], transitions: [] };

const setup = () => {
  const inner = new FixtureDriver(spec);
  const opened: string[] = [];
  const counts = { tabs: 0 };
  const driver: BrowserDriver = {
    open: async (u) => { opened.push(u); },
    applyAuth: (s) => inner.applyAuth(s),
    snapshot: () => inner.snapshot(),
    dispatch: (e) => inner.dispatch(e),
    close: () => inner.close(),
    evalScript: (js) => inner.evalScript(js),
    raw: (a) => inner.raw(a),
    tabs: () => { counts.tabs++; return inner.tabs(); },
    closeTab: (id) => inner.closeTab(id),
  };
  return { inner, opened, counts, guarded: withOriginGuard(driver, [ORIGIN], ORIGIN) };
};

describe('raw addresses without a scheme', () => {
  it('refuses a bare host for diff url, tab new, vitals and open before the browser is asked', async () => {
    const { guarded, inner } = setup();
    for (const argv of [['diff', 'url', 'example.com', 'staging.example.test'], ['tab', 'new', 'example.com'], ['vitals', 'example.com'], ['open', 'example.com'], ['window', 'new', '//evil.example/']]) {
      await expect(guarded.raw!(argv), argv.join(' ')).rejects.toThrow(/outside this environment/);
    }
    expect(inner.rawCalls).toEqual([]);
  });

  it('rewrites an address on the environment to a full address, and a path to the base', async () => {
    const { guarded, inner } = setup();
    await guarded.raw!(['tab', 'new', 'staging.example.test/a']);
    await guarded.raw!(['diff', 'url', '/b', `${ORIGIN}/c`]);
    expect(inner.rawCalls.filter((c) => c[0] !== 'tab' || c[1] === 'new').map((c) => c.join(' '))).toEqual([`tab new ${ORIGIN}/a`, `diff url ${ORIGIN}/b ${ORIGIN}/c`]);
  });

  it('vitals loads a page, so the page is checked afterwards like any other action', async () => {
    const away: FixtureSpec = { start: 'a', states: [{ sig: 'a', url: 'https://elsewhere.example/', elements: [] }], transitions: [] };
    const inner = new FixtureDriver(away);
    const opened: string[] = [];
    const w = withOriginGuard({ open: async (u) => { opened.push(u); }, applyAuth: (s) => inner.applyAuth(s), snapshot: () => inner.snapshot(), dispatch: (e) => inner.dispatch(e), close: () => inner.close(), raw: (a) => inner.raw(a) }, [ORIGIN], ORIGIN);
    await expect(w.raw!(['vitals'])).rejects.toThrow(/left this environment/);
    expect(opened).toEqual([ORIGIN]);
  });
});

describe('a page opened off the environment in another tab', () => {
  it('is closed after a script or a raw command, and the command says so', async () => {
    for (const run of [(g: BrowserDriver) => g.evalScript!("window.open('https://example.com')"), (g: BrowserDriver) => g.raw!(['press', 'Enter'])]) {
      const { guarded, inner } = setup();
      inner.extraTabs.push({ id: 't2', url: 'https://example.com/', active: false }, { id: 't3', url: `${ORIGIN}/ok`, active: false }, { id: 't4', url: 'about:blank', active: false });
      await expect(run(guarded)).rejects.toThrow(/outside this environment.*closed|closed.*outside this environment/);
      expect(inner.closedTabs).toEqual(['t2']); // the other environment tab and the blank one stay
    }
  });

  it('is not looked for after a read-only raw command, a tab list, or when every tab is on the environment', async () => {
    const { guarded, inner } = setup();
    inner.extraTabs.push({ id: 't2', url: 'https://example.com/', active: false });
    await guarded.raw!(['get', 'title']);
    await guarded.raw!(['tab', 'list']);
    expect(inner.closedTabs).toEqual([]);
    const ok = setup();
    ok.inner.extraTabs.push({ id: 't2', url: `${ORIGIN}/b`, active: false });
    await expect(ok.guarded.raw!(['press', 'Enter'])).resolves.toBeDefined();
    expect(ok.inner.closedTabs).toEqual([]);
  });
});

describe('a popup that loads after the sweep', () => {
  it('is closed at the start of the next step, once, and only after a script or raw command', async () => {
    const { guarded, inner, counts } = setup();
    // A page that was never asked to run a script costs the next read nothing extra.
    await guarded.snapshot();
    expect(counts.tabs).toBe(0);
    // The script opened a popup that was still blank when the sweep looked (twice) and loaded the other origin a moment later.
    await guarded.evalScript!("window.open('https://example.com')");
    const afterScript = counts.tabs;
    inner.extraTabs.push({ id: 't2', url: 'https://example.com/', active: false });
    await guarded.snapshot(); // the next step starts with a read
    expect(inner.closedTabs).toEqual(['t2']);
    expect(counts.tabs).toBeGreaterThan(afterScript);
    const afterSweep = counts.tabs;
    await guarded.snapshot();
    expect(counts.tabs).toBe(afterSweep); // one more look only
    // A raw command that moves nothing does not ask for it.
    await guarded.raw!(['get', 'title']);
    await guarded.snapshot();
    expect(counts.tabs).toBe(afterSweep);
    await guarded.raw!(['press', 'Enter']);
    const afterPress = counts.tabs;
    await guarded.snapshot();
    expect(counts.tabs).toBeGreaterThan(afterPress);
  });
});
