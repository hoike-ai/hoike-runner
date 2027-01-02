import { describe, expect, it } from 'vitest';
import type { Cdp, CdpMessage, CdpParams } from '../medium/browser/cdp.js';
import { secretForms } from '../contract/safety.js';
import { ASK_DRAWN, ASK_OBSERVER, WORLD } from './observer-script.js';
import { PageReader } from './page-reader.js';
import { ReadLog, type Box, type Read } from './rule.js';

// Every way a check can fail holds the frame. The browser here is played: a page with one line of text, and a password field when there is a box for one.
const SECRET = 'hunter2 & "Tr0ub4dor"';
const MAIN = 'S1';

class Page implements Cdp {
  over = false;
  text = 'Good morning';
  changed: { texts: string[]; over: boolean; moved?: boolean; drawing?: boolean } | null = { texts: [], over: false };
  /** What the page is now has gone to the screen. */
  drawn = true;
  field: Box | undefined;
  url = 'https://app.test/';
  /** A method that is refused, or never answers. */
  refuses = ''; silent = '';
  reader!: PageReader;

  async send(method: string, params: CdpParams = {}): Promise<CdpMessage> {
    if (method === this.silent) return new Promise(() => undefined);
    if (method === this.refuses) throw new Error('refused');
    return { result: this.answer(method, params) };
  }
  end(): void { this.over = true; }

  world(id: number): void { this.reader.heard({ method: 'Runtime.executionContextCreated', sessionId: MAIN, params: { context: { id, name: WORLD, auxData: { frameId: 'F1' } } } }); }

  private answer(method: string, params: CdpParams): CdpParams {
    switch (method) {
      case 'Target.getTargetInfo': return { targetInfo: { type: 'page', url: this.url } };
      case 'Target.attachToTarget': return { sessionId: MAIN };
      case 'Runtime.evaluate': { if (params['expression'] === ASK_DRAWN(true)) return { result: { value: this.drawn } }; const value = params['expression'] === ASK_OBSERVER ? this.changed : undefined; if (this.changed !== null) this.changed = { texts: [], over: false }; return { result: { value } }; }
      case 'Page.createIsolatedWorld': return { executionContextId: 9 };
      case 'DOMSnapshot.captureSnapshot': {
        const strings = ['F1', '#document', 'P', '#text', 'visible', 'none', this.text, 'INPUT', 'type', 'password', 'disc'];
        const on = this.field !== undefined;
        return { strings, documents: [{
          frameId: 0,
          nodes: { nodeName: [1, 2, 3, ...(on ? [7] : [])], nodeValue: [-1, -1, 6, -1], parentIndex: [-1, 0, 1, 0], attributes: [[], [], [], [8, 9]], backendNodeId: [1, 2, 3, 4] },
          layout: { nodeIndex: [2, ...(on ? [3] : [])], styles: [[4, 5], [4, 10]], text: [6, -1], bounds: [[0, 0, 100, 20], [5, 40, 100, 20]] },
        }] };
      }
      case 'DOM.getBoxModel': { const { x, y, width: w, height: h } = this.field!; const quad = [x, y, x + w, y, x + w, y + h, x, y + h]; return { model: { border: quad, content: quad, width: w } }; }
      case 'Page.getLayoutMetrics': return { cssVisualViewport: { offsetX: 0, offsetY: 0, scale: 1 } };
      default: return {};
    }
  }
}

const tick = (ms: number): Promise<void> => new Promise((r) => { setTimeout(r, ms); });

/** A read, a frame some time after it, and another read, as the camera does. `between` happens while the frame is on its way. */
async function film(before: (p: Page) => void, between: (p: Page) => void, values: readonly string[] = [SECRET]): Promise<ReturnType<ReadLog['verdict']>> {
  const page = new Page();
  before(page);
  const reader = page.reader = new PageReader(page, values, 50);
  const log = new ReadLog();
  await reader.attach('T1').catch(() => undefined);
  page.world(1);
  log.add(await reader.read());
  await tick(80);
  const drawn = Date.now();
  between(page);
  log.add(await reader.read());
  return log.verdict(drawn);
}
const nothing = (): void => undefined;

describe('a frame', () => {
  it('goes when the page is clean before it and after it', async () => {
    expect(await film(nothing, nothing)).toEqual({ send: true, boxes: [] });
  });
  it('goes with its secret fields named, when they stand still', async () => {
    const field = { x: 5, y: 40, width: 100, height: 20 };
    expect(await film((p) => { p.field = field; }, nothing)).toEqual({ send: true, boxes: [field] });
  });
});

describe('a frame is held', () => {
  const held = (why: string): unknown => ({ send: false, why });

  it('when a read failed', async () => {
    expect(await film(nothing, (p) => { p.refuses = 'DOMSnapshot.captureSnapshot'; })).toEqual(held('read_failed'));
    expect(await film((p) => { p.field = { x: 1, y: 1, width: 9, height: 9 }; }, (p) => { p.refuses = 'DOM.getBoxModel'; })).toEqual(held('read_failed'));
  });
  it('when a read timed out', async () => {
    expect(await film(nothing, (p) => { p.silent = 'DOMSnapshot.captureSnapshot'; })).toEqual(held('read_timed_out'));
  });
  it('when the observer is lost: its document went, it was never there, it gives no answer, or it heard more than it keeps', async () => {
    expect(await film(nothing, (p) => p.reader.heard({ method: 'Runtime.executionContextDestroyed', sessionId: MAIN, params: { executionContextId: 1 } }))).toEqual(held('observer_lost'));
    expect(await film(nothing, (p) => { p.changed = null; })).toEqual(held('observer_lost'));
    expect(await film(nothing, (p) => { p.refuses = 'Runtime.evaluate'; })).toEqual(held('observer_lost'));
    expect(await film(nothing, (p) => { p.changed = { texts: [], over: true }; })).toEqual(held('observer_lost'));
  });
  it('when a frame of another site came, until it has been read', async () => {
    expect(await film(nothing, (p) => p.reader.heard({ method: 'Target.attachedToTarget', sessionId: MAIN, params: { sessionId: 'S2', targetInfo: { type: 'iframe', targetId: 'F2' } } }))).toEqual(held('observer_lost'));
  });
  it('when a secret field moved', async () => {
    expect(await film((p) => { p.field = { x: 5, y: 40, width: 100, height: 20 }; }, (p) => { p.field = { x: 5, y: 41, width: 100, height: 20 }; })).toEqual(held('boxes_moved'));
  });
  it('when a secret field was elsewhere for a moment between two reads, though it is back', async () => {
    expect(await film((p) => { p.field = { x: 5, y: 40, width: 100, height: 20 }; }, (p) => { p.changed = { texts: [], over: false, moved: true }; })).toEqual(held('boxes_moved'));
  });
  it('when the browser may show something else than the page as it is now', async () => {
    expect(await film(nothing, (p) => { p.drawn = false; })).toEqual(held('not_drawn'));
    expect(await film(nothing, (p) => { p.changed = { texts: [], over: false, drawing: true }; })).toEqual(held('not_drawn'));
  });
  it('when the tab is unknown: none, gone, or the browser\'s own page', async () => {
    expect(await film((p) => { p.refuses = 'Target.attachToTarget'; }, nothing)).toEqual(held('unknown_target'));
    expect(await film((p) => { p.url = 'chrome://new-tab-page/'; }, nothing)).toEqual(held('unknown_target'));
    expect(await film(nothing, (p) => p.reader.heard({ method: 'Target.detachedFromTarget', params: { sessionId: MAIN } }))).toEqual(held('unknown_target'));
  });
  it.each(secretForms(SECRET))('when the page shows the secret as %s', async (form) => {
    expect(await film((p) => { p.text = `Key: ${form}`; }, nothing)).toEqual(held('secret_shown'));
    expect(await film(nothing, (p) => { p.text = `Key: ${form}`; })).toEqual(held('secret_shown'));
  });
  it.each(secretForms(SECRET))('when the secret came and went between two reads as %s', async (form) => {
    expect(await film(nothing, (p) => { p.changed = { texts: ['flash', form], over: false }; })).toEqual(held('secret_shown'));
  });
});

describe('the reads around a frame', () => {
  const clean = (from: number, to: number): Read => ({ from, to, clean: true, boxes: [] });
  const verdict = (reads: Read[], drawn = 1_000): boolean => { const log = new ReadLog(); reads.forEach((r) => log.add(r)); return log.verdict(drawn).send; };

  it('are one that ended well before it, one that began after it, and all between', () => {
    expect(verdict([clean(900, 930), clean(1_001, 1_010)])).toBe(true);
    expect(verdict([])).toBe(false);
    expect(verdict([clean(900, 960), clean(1_001, 1_010)])).toBe(false); // it ended too near the drawing
    expect(verdict([clean(900, 930)])).toBe(false);
    expect(verdict([clean(900, 930), clean(990, 1_010)])).toBe(false); // it began before the drawing
    expect(verdict([clean(900, 930), { from: 950, to: 960, clean: false, why: 'secret_shown' }, clean(1_001, 1_010)])).toBe(false);
    expect(verdict([{ from: 800, to: 810, clean: false, why: 'secret_shown' }, clean(900, 930), clean(1_001, 1_010)])).toBe(true);
  });
});

it('a read that is late is the one the next read waits for, so what the observer gave it is not lost', async () => {
  const page = new Page();
  const reader = page.reader = new PageReader(page, [SECRET], 40);
  await reader.attach('T1');
  page.world(1);
  let snapshots = 0;
  const send = page.send.bind(page);
  let go: () => void = nothing;
  page.send = async (method, params) => {
    if (method === 'DOMSnapshot.captureSnapshot' && ++snapshots === 1) await new Promise<void>((r) => { go = r; });
    return send(method, params);
  };
  page.changed = { texts: [SECRET], over: false };
  expect(await reader.read()).toMatchObject({ clean: false, why: 'read_timed_out' });
  setTimeout(() => go(), 10);
  expect(await reader.read()).toMatchObject({ clean: false, why: 'secret_shown' });
  expect(await reader.read()).toMatchObject({ clean: true });
});
