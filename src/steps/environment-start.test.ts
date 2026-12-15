import { describe, it, expect } from 'vitest';
import type { FixtureSpec } from '../core/driver.js';
import type { JourneyStep } from '../control/types.js';
import { engine, spyDriver, stepCtx } from './test-kit.js';

// A step never acts on a page that is off the environment. The page can move after any earlier check (a redirect
// after an awaited call, a setTimeout), so every step checks the page it STARTS on, and a look says so.
const ENV = 'http://fixture';
const spec: FixtureSpec = {
  start: 'home',
  states: [
    { sig: 'home', url: `${ENV}/`, elements: [{ ref: '@e1', role: 'button', name: 'Connect' }] },
    { sig: 'out', url: 'https://thirdparty.example/authorize', elements: [{ ref: '@e1', role: 'button', name: 'Allow' }], text: [{ text: 'Authorize this app', region: [] }] },
    { sig: 'blank', url: 'about:blank', elements: [] },
    { sig: 'err', url: 'chrome-error://chromewebdata/', elements: [] },
  ],
  transitions: [{ fromSig: 'out', eventKind: 'click', targetRef: '@e1', toSig: 'home' }],
};
const ctx = (d: ReturnType<typeof spyDriver>['driver'], over = {}) => stepCtx(d, { baseUrl: `${ENV}/`, allowedOrigins: [ENV], ...over });
/** A driver whose page is the foreign one, as if a redirect had landed after the last step's check. */
const onForeign = () => {
  const s = spyDriver(spec);
  const opened: string[] = [];
  const open = s.driver.open.bind(s.driver);
  s.driver.open = async (u) => { opened.push(u); return open(u); };
  s.driver.open('https://thirdparty.example/authorize').then(() => { opened.length = 0; });
  return { ...s, opened };
};

describe('a step that starts on a page outside the environment', () => {
  it.each([
    ['a typed click', { event: { kind: 'click' }, targetName: 'Allow' }],
    ['a fill', { event: { kind: 'fill', payload: 'x' }, targetName: 'Allow' }],
    ['a script', { event: { kind: 'script', payload: 'document.title' } }],
    ['a raw command', { event: { kind: 'raw', payload: ['click', '@e1'] } }],
    ['a read-only raw command', { event: { kind: 'raw', payload: ['get', 'title'] } }],
    ['a wait', { event: { kind: 'wait' }, wait: { for: { kind: 'text', contains: 'Authorize' } } }],
  ] as Array<[string, JourneyStep]>)('%s is refused, nothing is done, and the browser is sent back', async (_n, step) => {
    const w = onForeign();
    await new Promise((r) => setTimeout(r, 5));
    const o = await engine().execute(step, ctx(w.driver));
    expect(w.dispatched).toEqual([]);
    expect(w.scriptCalls).toEqual([]);
    expect(w.rawCalls).toEqual([]);
    expect(o.status).toBe('fail');
    expect(o.reason).toMatch(/had left this environment/);
    expect(o.reason).toContain('thirdparty.example');
    expect(o.reason).toMatch(/nothing was done/);
    expect(w.opened).toEqual([`${ENV}/`]);
    expect(o.after.url).toBe(`${ENV}/`); // the page the browser is on now
    expect(o.before.url).toBe('https://thirdparty.example/authorize');
  });

  it('the next step, on the page the browser was sent back to, runs normally', async () => {
    const w = onForeign();
    await new Promise((r) => setTimeout(r, 5));
    await engine().execute({ event: { kind: 'click' }, targetName: 'Allow' }, ctx(w.driver));
    const next = await engine().execute({ event: { kind: 'raw', payload: ['get', 'title'] } }, ctx(w.driver));
    expect(next.status).toBe('pass');
  });

  it('a blank page, a browser error page and a context with no allowed origins are not "outside"', async () => {
    for (const sig of ['blank', 'err']) {
      const s = spyDriver({ ...spec, start: sig });
      const o = await engine().execute({ event: { kind: 'raw', payload: ['get', 'title'] } }, ctx(s.driver));
      expect(o.status, sig).toBe('pass');
    }
    const free = onForeign();
    await new Promise((r) => setTimeout(r, 5));
    const o = await engine().execute({ event: { kind: 'raw', payload: ['get', 'title'] } }, stepCtx(free.driver)); // a fixture run: no environment
    expect(o.status).toBe('pass');
  });

  it('a look at the page says it is outside and sends the browser back, so a screen never shows a third party as the app', async () => {
    const w = onForeign();
    await new Promise((r) => setTimeout(r, 5));
    const { state, screen } = await engine().observe(ctx(w.driver));
    expect(w.opened).toEqual([`${ENV}/`]);
    expect(state.url).toBe(`${ENV}/`);
    expect(screen.alerts.join(' ')).toMatch(/had left this environment.*thirdparty\.example.*sent back/);
    // An ordinary page: no alert, no navigation.
    const home = spyDriver(spec);
    const ok = await engine().observe(ctx(home.driver));
    expect(ok.screen.alerts).toEqual([]);
  });
});
