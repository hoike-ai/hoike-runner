import vm from 'node:vm';
import { describe, expect, it } from 'vitest';
import { loadingTrackerPart, measurementInitParts, webVitalsPart } from './init-parts.js';

// The two init script parts lane M hands lane P's assembler. They run before the page does, so they are tested the way they run: as text,
// compiled, then executed under Node's vm with a stand-in page. (The real browser is the integration test's job.)

const CTX = { role: 'leader', readOnly: true, deviceClass: 'phone' as const, origins: ['https://x.example'] };

interface FakeNode {
  tagName: string;
  id?: string;
  text?: string;
  attrs?: Record<string, string>;
  visible?: boolean;
  parent?: FakeNode | null;
}

interface World {
  run: (src: string) => void;
  win: Record<string, unknown>;
  /** Runs the timers that are due (each once; the ones they set wait for the next tick). */
  tick: () => void;
  /** Runs the idle callbacks that were asked for. */
  idleTick: () => void;
  setNodes: (n: FakeNode[]) => void;
  now: { value: number };
  /** The delay of every timer set so far. */
  delays: number[];
  /** What a scan costs: every query of the page takes this long. */
  scanCostMs: { value: number };
  hidden: { value: boolean };
  idle: { callbacks: Array<{ fn: () => void; timeout: number | undefined }> };
  observersMade: { count: number };
}

function trackerWorld(initial: FakeNode[], opts: { withIdle?: boolean } = {}): World {
  const nodes = { list: initial };
  const now = { value: 1000 };
  const scanCostMs = { value: 0 };
  const hidden = { value: false };
  const delays: number[] = [];
  const timers: Array<() => void> = [];
  const idle: World['idle'] = { callbacks: [] };
  const observersMade = { count: 0 };
  const wrap = (n: FakeNode): Record<string, unknown> => ({
    nodeType: 1, tagName: n.tagName, id: n.id ?? '', textContent: n.text ?? '', innerText: n.text ?? '',
    parentElement: n.parent ?? null, previousElementSibling: null,
    getAttribute: (a: string) => n.attrs?.[a] ?? null,
    hasAttribute: (a: string) => n.attrs !== undefined && a in n.attrs,
    getBoundingClientRect: () => ({ width: n.visible === false ? 0 : 10, height: n.visible === false ? 0 : 10, left: 0, top: 0, right: 10, bottom: 10 }),
    checkVisibility: () => n.visible !== false,
  });
  const doc: Record<string, unknown> = {
    querySelectorAll: (sel: string) => { now.value += scanCostMs.value; return sel.includes('progressbar') ? nodes.list.map(wrap) : []; },
    getElementById: () => null,
    documentElement: {},
    get hidden() { return hidden.value; },
  };
  const win: Record<string, unknown> = { performance: { now: () => now.value } };
  if (opts.withIdle === true) win['requestIdleCallback'] = (fn: () => void, o?: { timeout?: number }) => { idle.callbacks.push({ fn, timeout: o?.timeout }); return 1; };
  win['window'] = win;
  const context = vm.createContext({
    window: win, document: doc, performance: win['performance'], Object, Array, String, Math, JSON, Number,
    setInterval: () => { throw new Error('the tracker must not poll on an interval'); },
    setTimeout: (fn: () => void, ms: number) => { delays.push(ms); timers.push(fn); return 2; },
    clearTimeout: () => undefined,
    MutationObserver: class { constructor() { observersMade.count++; } observe(): void { /* stand-in */ } },
  });
  return {
    win,
    run: (src) => { vm.runInContext(src, context); },
    tick: () => { for (const t of timers.splice(0)) t(); },
    idleTick: () => { for (const c of idle.callbacks.splice(0)) c.fn(); },
    setNodes: (n) => { nodes.list = n; },
    now, delays, scanCostMs, hidden, idle, observersMade,
  };
}

describe('the loading tracker part', () => {
  const part = loadingTrackerPart();

  it('is a named part that applies to every browser, writes no console lines and goes before web-vitals', () => {
    expect(part).toMatchObject({ name: 'loading-tracker', version: '2' });
    expect(part.appliesTo(CTX)).toBe(true);
    expect(part.consolePrefix).toBeUndefined();
    expect(part.order).toBeLessThan(webVitalsPart().order);
    expect(part.source(CTX)).toBe(part.source({ ...CTX, readOnly: false }));
    expect(() => new vm.Script(part.source(CTX))).not.toThrow();
  });

  it('remembers when a busy indicator appeared and moves it to the history when it clears', () => {
    const w = trackerWorld([{ tagName: 'DIV', id: 'spin', attrs: { role: 'progressbar' } }]);
    w.run(part.source(CTX));
    const busy = w.win['__hoikeBusy'] as { active: Record<string, { since: number }>; history: Array<{ key: string; since: number; until: number }> };
    expect(Object.keys(busy.active)).toEqual([]);
    w.tick(); // the first scan
    expect(Object.keys(busy.active)).toEqual(['div:nth-of-type(1)']);
    expect(busy.active['div:nth-of-type(1)']!.since).toBe(1000);
    w.now.value = 4000;
    w.tick(); // still there: the same since
    expect(busy.active['div:nth-of-type(1)']!.since).toBe(1000);
    w.setNodes([]);
    w.now.value = 6000;
    w.tick();
    expect(Object.keys(busy.active)).toEqual([]);
    expect(busy.history).toEqual([{ key: 'div:nth-of-type(1)', since: 1000, until: 6000 }]);
  });

  it('does not count an indicator that is not visible, and installs once', () => {
    const w = trackerWorld([{ tagName: 'DIV', id: 'hidden', attrs: { role: 'progressbar' }, visible: false }]);
    w.run(part.source(CTX));
    w.tick();
    const busy = w.win['__hoikeBusy'] as { active: Record<string, unknown> };
    expect(busy.active).toEqual({});
    w.run(part.source(CTX));
    expect(w.win['__hoikeBusy']).toBe(busy);
  });

  it('counts a status or live region only while it says it is loading', () => {
    const w = trackerWorld([
      { tagName: 'DIV', id: 'saved', attrs: { role: 'status' }, text: 'Saved' },
      { tagName: 'P', id: 'wait', attrs: { 'aria-live': 'polite' }, text: 'Please wait, loading your groups' },
    ]);
    w.run(part.source(CTX));
    w.tick();
    const busy = w.win['__hoikeBusy'] as { active: Record<string, unknown> };
    expect(Object.keys(busy.active)).toHaveLength(1);
  });

  it('costs next to nothing on a page that never stops changing: no mutation observer, one scan a second at most, none while hidden', () => {
    const src = part.source(CTX);
    expect(src).not.toContain('MutationObserver');
    expect(src).not.toContain('setInterval');
    const w = trackerWorld([]);
    w.run(src);
    expect(w.observersMade.count).toBe(0);
    // Page changes do not make it scan: only its own timer does, and that is at least a second apart.
    w.setNodes([{ tagName: 'DIV', id: 'late', attrs: { role: 'progressbar' } }]);
    expect(Object.keys((w.win['__hoikeBusy'] as { active: Record<string, unknown> }).active)).toEqual([]);
    expect(w.delays).toEqual([1000]);
    w.hidden.value = true;
    w.tick(); // hidden: it does not scan, and sets the next timer
    expect(Object.keys((w.win['__hoikeBusy'] as { active: Record<string, unknown> }).active)).toEqual([]);
    expect(w.delays).toEqual([1000, 1000]);
    w.hidden.value = false;
    w.tick();
    expect(Object.keys((w.win['__hoikeBusy'] as { active: Record<string, unknown> }).active)).toEqual(['div:nth-of-type(1)']);
  });

  it('scans less often when a scan is expensive, so it never takes more than about one percent of the page', () => {
    const w = trackerWorld([{ tagName: 'DIV', id: 'spin', attrs: { role: 'progressbar' } }]);
    w.scanCostMs.value = 12;
    w.run(part.source(CTX));
    w.tick();
    w.tick();
    const busy = w.win['__hoikeBusy'] as { scans: number; scanMs: number };
    expect(busy.scans).toBe(2);
    expect(busy.scanMs).toBeGreaterThanOrEqual(24); // what it costs is counted, so it can be read
    expect(w.delays[0]).toBe(1000);
    expect(w.delays[1]).toBeGreaterThanOrEqual(1200); // a scan that took 12 ms or more waits a hundred times that
    expect(w.delays[1]).toBeLessThanOrEqual(3000);
  });

  it('scans in idle time when the browser has any, with a deadline so it still happens on a busy page', () => {
    const w = trackerWorld([{ tagName: 'DIV', id: 'spin', attrs: { role: 'progressbar' } }], { withIdle: true });
    w.run(part.source(CTX));
    const busy = w.win['__hoikeBusy'] as { active: Record<string, unknown> };
    w.tick(); // the timer fires: it asks for idle time and has not scanned yet
    expect(w.idle.callbacks).toHaveLength(1);
    expect(w.idle.callbacks[0]!.timeout).toBe(2000);
    expect(Object.keys(busy.active)).toEqual([]);
    w.idleTick(); // the idle callback runs the scan
    expect(Object.keys(busy.active)).toHaveLength(1);
  });
});

describe('the web-vitals part', () => {
  const part = webVitalsPart();

  it('is a named part with the web-vitals attribution build in it, and compiles', () => {
    expect(part).toMatchObject({ name: 'web-vitals', version: '1' });
    expect(part.appliesTo(CTX)).toBe(true);
    const src = part.source(CTX);
    expect(src).toContain('webVitals');
    expect(src).toContain('onLCP');
    expect(src.length).toBeGreaterThan(10_000);
    expect(() => new vm.Script(src)).not.toThrow();
    expect(part.source(CTX)).toBe(src);
  });

  it('installs its collector once and survives a browser without the observers', () => {
    const win: Record<string, unknown> = { performance: { now: () => 1 } };
    win['window'] = win;
    const ctx = vm.createContext({ window: win, document: { readyState: 'loading', addEventListener: () => undefined }, performance: win['performance'], Object, Array, String, Math, JSON, Number, Error });
    vm.runInContext(part.source(CTX), ctx);
    const v = win['__hoikeVitals'];
    expect(v).toEqual({ inp: [] });
    vm.runInContext(part.source(CTX), ctx);
    expect(win['__hoikeVitals']).toBe(v);
  });
});

describe('measurementInitParts', () => {
  it('lists both parts in assembly order', () => {
    expect(measurementInitParts().map((p) => p.name)).toEqual(['loading-tracker', 'web-vitals']);
  });
});
