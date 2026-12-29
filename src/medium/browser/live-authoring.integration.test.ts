import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import http from 'node:http';
import { readFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { AgentBrowserDriver } from './agent-browser-driver.js';
import { AgentBrowserCli } from './cli.js';
import { parseSnapshot, type AgentSnapshotData } from './snapshot.js';
import { dateSegmentValues, type BrowserDriver } from '../../core/driver.js';
import { NAMED_DEVICES } from '../../control/devices.js';
import { createAgentBrowserDriver } from './agent-browser-driver.js';
import { withOriginGuard } from '../../screens/origin-guard.js';
import { withSettleOnNavigate } from './settle.js';
import { selectorTarget } from './target-ref.js';

// Opt-in: a real agent-browser (0.45.1) and Chrome against test/fixtures/live-authoring/*.html and a local HTTP server.
//   HOIKE_AB_BIN=/path/to/agent-browser pnpm vitest run src/medium/browser/live-authoring.integration.test.ts
// It never touches a network outside 127.0.0.1.
const BIN = process.env['HOIKE_AB_BIN'];
const FIXTURES = join(import.meta.dirname, '..', '..', '..', 'test', 'fixtures', 'live-authoring');
const page = (name: string): string => pathToFileURL(join(FIXTURES, name)).toString();

describe.skipIf(!BIN)('live authoring against a real browser', () => {
  const session = `la-it-${String(process.pid)}`;
  const bin = BIN ? { binary: BIN } : {};
  const driver = new AgentBrowserDriver({ cli: new AgentBrowserCli({ session, allowEval: false, ...bin }) });
  // The assertions read the page with script, which the driver's own CLI refuses on purpose.
  const probe = new AgentBrowserCli({ session, ...bin });
  const evalJs = async <T>(js: string): Promise<T> => (await probe.run<{ result: T }>(['eval', js])).result;

  afterAll(async () => {
    await driver.close().catch(() => undefined);
  });

  it('real Chrome: iPhone 15 gives a 393px viewport (opt-in)', async () => {
    const vp = await driver.setDevice('iPhone 15');
    expect(vp).toEqual({ width: 393, height: 852, scale: 3, mobile: true });
    await driver.open(page('form.html'));
    expect(await evalJs<unknown[]>('[innerWidth, innerHeight, devicePixelRatio, /iPhone/.test(navigator.userAgent)]')).toEqual([393, 852, 3, true]);
    expect((await driver.elementBoxes()).viewport).toEqual({ width: 393, height: 852 });

    // A custom viewport keeps the user agent of the session but sets its own size and scale.
    expect(await driver.setDevice({ width: 360, height: 640, scale: 2 })).toEqual({ width: 360, height: 640, scale: 2, mobile: false });
    expect(await evalJs<unknown[]>('[innerWidth, innerHeight, devicePixelRatio]')).toEqual([360, 640, 2]);
    expect(await driver.setDevice('Desktop')).toEqual({ width: 1280, height: 800, scale: 1, mobile: false });
    // The other verified named devices report the sizes recorded in src/control/devices.ts.
    for (const [name, w, h] of [['iPhone 16', 393, 852], ['Pixel 9', 412, 923], ['Galaxy S25', 360, 800], ['iPad', 820, 1180]] as const) {
      const got = await driver.setDevice(name);
      expect([got.width, got.height], name).toEqual([w, h]);
      expect(await evalJs<number>('innerWidth'), name).toBe(w);
    }
  }, 120_000);

  it('real Chrome: setDateField sets a date and a datetime-local (opt-in)', async () => {
    await driver.setDevice('iPhone 15');
    await driver.open(page('form.html'));
    const fresh = await driver.snapshot();
    const [date, starts, time] = fresh.dateFields!;
    expect(date!.segments.every((s) => s.value === '')).toBe(true);

    await driver.setDateField(date!, '2026-12-01');
    let snap = await driver.snapshot();
    expect(snap.dateFields![0]!.segments.map((s) => `${s.unit}=${s.value}`)).toEqual(['month=12', 'day=01', 'year=2026']);
    expect(await evalJs<string>("document.getElementById('date').value")).toBe('2026-12-01');

    // Overwrite, then a datetime-local with an AM/PM segment (18:05 is 06:05 PM), then midnight (12:30 AM).
    await driver.setDateField(snap.dateFields![0]!, '2027-03-15');
    expect(await evalJs<string>("document.getElementById('date').value")).toBe('2027-03-15');
    snap = await driver.snapshot();
    await driver.setDateField(snap.dateFields![1]!, '2026-12-01T18:05');
    expect(await evalJs<string>("document.getElementById('starts').value")).toBe('2026-12-01T18:05');
    snap = await driver.snapshot();
    expect(snap.dateFields![1]!.segments.map((s) => s.value)).toEqual(['12', '01', '2026', '06', '05', 'PM']);
    // The parsed segments are exactly what dateSegmentValues says the field should show: the caller's value guard.
    const want = dateSegmentValues(snap.dateFields![1]!, '2026-12-01T18:05');
    expect(Object.fromEntries(snap.dateFields![1]!.segments.map((s) => [s.unit, s.value]))).toEqual(want);
    await driver.setDateField(snap.dateFields![1]!, '2026-12-02T00:30');
    expect(await evalJs<string>("document.getElementById('starts').value")).toBe('2026-12-02T00:30');

    snap = await driver.snapshot();
    await driver.setDateField(snap.dateFields![2]!, '12:00');
    expect(await evalJs<string>("document.getElementById('time').value")).toBe('12:00');
    snap = await driver.snapshot();
    await driver.setDateField(snap.dateFields![2]!, '00:00');
    expect(await evalJs<string>("document.getElementById('time').value")).toBe('00:00');
    expect(time!.kind).toBe('time');
  }, 180_000);

  it('real Chrome: snapshot shows the overlap warning text and the select options (opt-in)', async () => {
    await driver.setDevice('iPhone 15');
    await driver.open(page('form.html'));
    const before = await driver.snapshot();
    expect(before.text!.map((t) => t.text)).toEqual(['Last saved: never']);
    const cadence = before.elements.find((e) => e.role === 'combobox' && e.name === 'Cadence')!;
    expect(cadence.options).toEqual([{ label: 'Weekly', selected: true }, { label: 'Biweekly', selected: false }]);
    expect(cadence.value).toBe('Weekly');

    // The page shows its warning for 2026-12-01 only.
    await driver.setDateField(before.dateFields![0]!, '2026-12-01');
    const after = await driver.snapshot();
    expect(after.text!.map((t) => t.text)).toContain('Oops! That date/time overlaps another meeting.');
    expect(after.sig).toBe(before.sig); // text and values never move the signature

    // Field values, selecting an option, and a value with a colon and quotes.
    const title = after.elements.find((e) => e.name === 'Title')!;
    await driver.dispatch({ kind: 'fill', target: { ref: title.ref }, payload: 'Chapter "3": 4' });
    await driver.dispatch({ kind: 'select', target: { ref: cadence.ref }, payload: 'Biweekly' });
    const filled = await driver.snapshot();
    expect(filled.elements.find((e) => e.name === 'Title')!.value).toBe('Chapter "3": 4');
    expect(filled.elements.find((e) => e.name === 'Cadence')!.value).toBe('Biweekly');
    expect(filled.elements.find((e) => e.name === 'Cadence')!.options).toEqual([{ label: 'Weekly', selected: false }, { label: 'Biweekly', selected: true }]);

    // `select` of an option that does not exist is an error (0.45.1), and the field keeps its value. The executor looks for the option before dispatch all the same, to say it in its own words.
    await expect(driver.dispatch({ kind: 'select', target: { ref: cadence.ref }, payload: 'Monthly' })).rejects.toThrow(/option_not_found/);
    expect((await driver.snapshot()).elements.find((e) => e.name === 'Cadence')!.value).toBe('Biweekly');
    await driver.dispatch({ kind: 'select', target: { ref: cadence.ref }, payload: 'Biweekly' });

    // States, check/uncheck and a dialog.
    const save = filled.elements.find((e) => e.name === 'Save')!;
    expect(save.states).toEqual(['disabled']);
    const remind = filled.elements.find((e) => e.name === 'Remind me')!;
    expect(remind.states).toEqual(['unchecked']);
    await driver.dispatch({ kind: 'check', target: { ref: remind.ref } });
    expect((await driver.snapshot()).elements.find((e) => e.name === 'Remind me')!.states).toEqual(['checked']);
    await driver.dispatch({ kind: 'uncheck', target: { ref: remind.ref } });
    expect((await driver.snapshot()).elements.find((e) => e.name === 'Remind me')!.states).toEqual(['unchecked']);
    const more = filled.elements.find((e) => e.name === 'More options')!;
    await driver.dispatch({ kind: 'click', target: { ref: more.ref } });
    expect((await driver.snapshot()).elements.find((e) => e.name === 'More options')!.states).toEqual(['expanded']);

    const opener = (await driver.snapshot()).elements.find((e) => e.name === 'Open dialog')!;
    await driver.dispatch({ kind: 'click', target: { ref: opener.ref } });
    const withDialog = await driver.snapshot();
    expect(withDialog.dialogs).toEqual([{ role: 'dialog', name: 'Confirm plan' }]);
    expect(withDialog.text).toEqual([{ text: 'Are you sure?', region: [{ role: 'dialog', name: 'Confirm plan' }] }]);
  }, 180_000);

  it('real Chrome: the plain snapshot and the compact one have the same refs and sig, and the plain one the page text (opt-in)', async () => {
    await driver.open(page('misc.html'));
    const plain = await probe.run<AgentSnapshotData>(['snapshot']);
    const compact = await probe.run<AgentSnapshotData>(['snapshot', '-c']);
    expect(compact.refs).toEqual(plain.refs);
    expect(parseSnapshot(compact, 'u').sig).toBe(parseSnapshot(plain, 'u').sig);
    expect(parseSnapshot(plain, 'u').text!.map((t) => t.text)).toContain('Mixed bold and plain text.');
    const snap = await driver.snapshot();
    expect(snap.elements.find((e) => e.name === 'Password')!.value).toBe('[hidden]');
    expect(snap.elements.find((e) => e.name === 'Notes')!.value).toBe('line one\nline two');
  }, 60_000);

  describe('blockRoutes', () => {
    const hits: string[] = [];
    let server: http.Server;
    let base = '';
    beforeAll(async () => {
      server = http.createServer((req, res) => {
        hits.push(`${req.method ?? ''} ${req.url ?? ''}`);
        if ((req.url ?? '') === '/' || (req.url ?? '').startsWith('/second')) {
          res.writeHead(200, { 'content-type': 'text/html' }).end('<!doctype html><title>p</title><main><h1>probe</h1></main>');
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' }).end('{"ok":true}');
      });
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      base = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
    });
    afterAll(async () => {
      server.closeAllConnections(); // Chrome keeps its connections alive
      await new Promise<void>((resolve) => server.close(() => resolve()));
    });

    const post = (path: string): Promise<string> =>
      evalJs<string>(`fetch(${JSON.stringify(path)}, { method: 'POST' }).then((r) => 'ok ' + r.status).catch(() => 'blocked')`);

    it('blockRoutes aborts a prefix of the page origin, keeps other requests, and survives a navigation (opt-in)', async () => {
      await driver.open(`${base}/`);
      expect(await driver.blockRoutes(['**/api/billing/**', '/api/payments/*'])).toEqual({ applied: true });
      expect(await post('/api/billing/charge')).toBe('blocked');
      expect(await post('/api/billing/a/b?x=1')).toBe('blocked');
      expect(await post('/api/payments/pay')).toBe('blocked');
      expect(await post('/api/groups')).toBe('ok 200');
      expect(await post('/x/api/billing/y')).toBe('ok 200'); // a prefix of the origin, not "contains"
      await driver.open(`${base}/second`);
      expect(await post('/api/billing/charge')).toBe('blocked'); // still routed after a navigation
      expect(hits.filter((h) => h.includes('/api/billing/charge') || h.includes('/api/payments/'))).toEqual([]); // never reached the server
    }, 90_000);

    it('a glob with a wildcard in the middle is not applied and is reported (opt-in)', async () => {
      await driver.open(`${base}/`);
      expect(await driver.blockRoutes(['/api/*/invites'])).toEqual({ applied: false });
      expect(await post('/api/groups/invites')).toBe('ok 200');
    }, 60_000);
  });
});

// Escape hatches and diagnostics, against a local server (so reads of network and storage have something to see).
describe.skipIf(!BIN)('live authoring escape hatches against a real browser', () => {
  const session = `la-a1-${String(process.pid)}`;
  const bin = BIN ? { binary: BIN } : {};
  // The real factory: a strict CLI for typed steps and a raw-policy CLI for the hatches, as sessions build it.
  const raw = createAgentBrowserDriver(session, bin);
  let server: http.Server;
  let base = '';
  let guarded: BrowserDriver;

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      const url = req.url ?? '/';
      if (url.startsWith('/selectors.html')) {
        res.writeHead(200, { 'content-type': 'text/html', 'set-cookie': ['sid=SESSIONSECRETVALUE0123456789; Path=/'] }).end(readFileSync(join(FIXTURES, 'selectors.html')));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ ok: true, path: url }));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
    guarded = withOriginGuard(withSettleOnNavigate(raw), [base], base);
  });
  afterAll(async () => {
    await raw.close().catch(() => undefined);
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  const out = async (): Promise<string> => String((await guarded.evalScript!("document.getElementById('out').textContent")).value);

  it('real Chrome: steps can aim by CSS selector, label, placeholder, test id, text and role', async () => {
    await guarded.open(`${base}/selectors.html`);
    await guarded.snapshot(); // refs are not needed for selectors, but a snapshot is the normal rhythm
    await guarded.dispatch({ kind: 'fill', target: { ref: selectorTarget('label', 'Nickname') }, payload: 'Hana' });
    expect((await guarded.inspect!({ what: 'value', target: '#nick' })).value).toBe('Hana');
    await guarded.dispatch({ kind: 'fill', target: { ref: selectorTarget('placeholder', 'Your nickname') }, payload: 'Kai' });
    expect((await guarded.inspect!({ what: 'value', target: selectorTarget('testid', 'nick-input') })).value).toBe('Kai');
    await guarded.dispatch({ kind: 'click', target: { ref: '#go' } });
    expect(await out()).toBe('went Kai');
    await guarded.dispatch({ kind: 'click', target: { ref: 'button.secondary' } });
    expect(await out()).toBe('second');
    await guarded.dispatch({ kind: 'click', target: { ref: selectorTarget('testid', 'go-btn') } });
    expect(await out()).toBe('went Kai');
    await guarded.dispatch({ kind: 'click', target: { ref: selectorTarget('role', 'button', { name: 'Stop now' }) } });
    expect(await out()).toBe('stop');
    await guarded.dispatch({ kind: 'click', target: { ref: selectorTarget('text', 'Go', { exact: true }) } }).catch(() => undefined); // two buttons say Go: whichever agent-browser picks, it must not throw a mapping error
    await guarded.dispatch({ kind: 'check', target: { ref: selectorTarget('label', 'I agree') } });
    expect((await guarded.inspect!({ what: 'checked', target: '#agree' })).value).toBe(true);
    await guarded.dispatch({ kind: 'uncheck', target: { ref: '#agree' } });
    expect((await guarded.inspect!({ what: 'checked', target: '#agree' })).value).toBe(false);
  }, 180_000);

  it('real Chrome: evalScript, raw and inspect return scrubbed JSON; a password value is never returned', async () => {
    await guarded.open(`${base}/selectors.html`);
    expect((await guarded.evalScript!("({ title: document.title, n: 1 + 1, cookie: document.cookie })")).value).toEqual({ title: 'Selectors probe', n: 2, cookie: '[redacted]' });
    expect((await guarded.evalScript!('document.cookie')).value).toBe('[redacted]'); // a bare cookie string: caught by shape
    await expect(guarded.evalScript!("throw new Error('boom')")).rejects.toThrow(/boom/);
    expect((await guarded.raw!(['get', 'title'])).value).toMatchObject({ title: 'Selectors probe' });
    expect((await guarded.raw!(['get', 'count', 'button'])).value).toMatchObject({ count: 3 });
    expect((await guarded.inspect!({ what: 'text', target: 'h1' })).value).toBe('Selectors');
    expect((await guarded.inspect!({ what: 'visible', target: '#go' })).value).toBe(true);
    expect((await guarded.inspect!({ what: 'box', target: '#go' })).value).toMatchObject({ width: expect.any(Number) as number });
    expect((await guarded.inspect!({ what: 'styles', target: '#go', name: 'display' })).value).toEqual({ display: 'inline-block' });
    expect((await guarded.inspect!({ what: 'attr', target: '#go', name: 'data-testid' })).value).toBe('go-btn');
    expect((await guarded.inspect!({ what: 'value', target: '#pw' })).value).toBe('[hidden]');
    expect((await guarded.inspect!({ what: 'count', target: 'button' })).value).toBe(3);
    await expect(guarded.raw!(['chat', 'hello'])).rejects.toThrow(/refused/);
    await expect(guarded.raw!(['close'])).rejects.toThrow(/refused/);
  }, 120_000);

  it('real Chrome: the origin guard covers raw and script', async () => {
    await guarded.open(`${base}/selectors.html`);
    await expect(guarded.raw!(['open', 'https://example.com/'])).rejects.toThrow(/outside this environment/);
    await expect(guarded.raw!(['click', '#away'])).rejects.toThrow(/outside this environment|leads outside/);
    await expect(guarded.dispatch({ kind: 'click', target: { ref: '#away' } })).rejects.toThrow(/outside this environment|leads outside/);
    expect((await guarded.snapshot()).url).toContain('/selectors.html');
    // A script that navigates away is sent back to the start page.
    await expect(guarded.evalScript!("location.href = 'http://127.0.0.1:1/never'; 1")).rejects.toThrow(/left this environment|sent back|outside/);
    expect((await guarded.snapshot()).url.startsWith(base)).toBe(true);
  }, 120_000);

  it('real Chrome: a bare address is refused, and a tab a script or a command opens off the environment is closed', async () => {
    await guarded.open(`${base}/selectors.html`);
    const port = new URL(base).port;
    // 0.27.0: `open` prepends https:// to a bare host, and `diff url` cannot load one at all. Either way the guard refuses first.
    for (const argv of [['open', `localhost:${port}/x`], ['tab', 'new', `localhost:${port}/x`], ['diff', 'url', `localhost:${port}/a`, `${base}/b`], ['vitals', `localhost:${port}/x`], ['window', 'new', `//localhost:${port}/x`]]) {
      await expect(guarded.raw!(argv), argv.join(' ')).rejects.toThrow(/outside this environment/);
    }
    expect(await guarded.tabs!()).toHaveLength(1);
    // A script opens a page on another origin (localhost is not 127.0.0.1): the tab is closed and the script is told.
    await expect(guarded.evalScript!(`window.open('http://localhost:${port}/popup'); 1`)).rejects.toThrow(/outside this environment|left this environment/);
    const tabs = await guarded.tabs!();
    expect(tabs.map((t) => t.url.startsWith(base) || t.url === 'about:blank')).toEqual(tabs.map(() => true));
    expect((await guarded.snapshot()).url.startsWith(base)).toBe(true);
    // A tab on the environment is left alone.
    await guarded.raw!(['tab', 'new', `${base}/other`]);
    expect((await guarded.tabs!()).length).toBe(2);
    await guarded.raw!(['tab', 'close']);
    expect((await guarded.tabs!()).length).toBe(1);
  }, 120_000);

  it('real Chrome: network, console and storage reads show what happened and hide auth secrets', async () => {
    await guarded.open(`${base}/selectors.html`);
    await guarded.readNetwork!({ clear: true });
    await guarded.evalScript!("localStorage.setItem('theme','dark'); localStorage.setItem('jwt','eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1In0.c2ln'); sessionStorage.setItem('step','2'); console.error('save failed for Bearer abcdef0123456789'); fetch('/api/groups?token=abcdefghijklmnopqrstuvwxyz0123456789', { method: 'POST', body: JSON.stringify({ name: 'Hoike QA', password: 'hunter2' }) }).then((r) => r.status)");
    await new Promise((r) => setTimeout(r, 500));
    const net = await guarded.readNetwork!({ filter: '/api/', bodies: true });
    expect(net.requests).toHaveLength(1);
    expect(net.requests[0]).toMatchObject({ method: 'POST', status: 200, resourceType: 'Fetch' });
    expect(net.requests[0]!.url).toBe(`${base}/api/groups?token=…`);
    expect(net.requests[0]!.requestBody).toContain('Hoike QA');
    expect(JSON.stringify(net)).not.toMatch(/hunter2|abcdefghijklmnop/);
    expect(net.requests[0]!.responseBody).toContain('"ok":true');
    expect((await guarded.readNetwork!({ clear: true, filter: '/api/' })).total).toBe(1);
    expect((await guarded.readNetwork!({ filter: '/api/' })).total).toBe(0); // cleared: only newer requests next time

    const cons = await guarded.readConsole!();
    expect(cons.messages.some((m) => m.level === 'error' && m.text.includes('save failed') && !m.text.includes('abcdef0123456789'))).toBe(true);

    const store = await guarded.readStorage!();
    expect(store.local).toEqual({ theme: 'dark', jwt: '[redacted]' });
    expect(store.session).toEqual({ step: '2' });
    expect(store.cookies.map((c) => [c.name, c.value])).toEqual([['sid', '[redacted]']]);
    expect(JSON.stringify(store)).not.toContain('SESSIONSECRETVALUE');
    expect(JSON.stringify((await guarded.raw!(['cookies', 'get'])).value)).not.toContain('SESSIONSECRETVALUE');
  }, 120_000);

  it('real Chrome: device, colour scheme, reduced motion, geolocation and offline change mid-session', async () => {
    await guarded.open(`${base}/selectors.html`);
    // Every device Hoʻike suggests: its size, and a touch screen as the page finds it.
    const asked = "[innerWidth, innerHeight, devicePixelRatio, navigator.maxTouchPoints > 0, 'ontouchstart' in window, matchMedia('(pointer: coarse)').matches, matchMedia('(hover: none)').matches, /Mobile|iPhone|iPad|Android/.test(navigator.userAgent)]";
    for (const [name, p] of Object.entries(NAMED_DEVICES).filter(([, x]) => x.emulated)) {
      expect(await guarded.setDevice!(name)).toMatchObject({ width: p.width, height: p.height, mobile: true });
      await guarded.open(`${base}/selectors.html`);
      expect([name, ...(await guarded.evalScript!(asked)).value as unknown[]]).toEqual([name, p.width, p.height, p.scale, true, true, true, true, true]);
    }
    expect(await guarded.setDevice!('Pixel 9')).toMatchObject({ width: 412, height: 923, mobile: true });
    expect((await guarded.evalScript!('innerWidth')).value).toBe(412);
    expect(await guarded.setDevice!('iPad')).toMatchObject({ width: 820, height: 1180 });
    expect((await guarded.evalScript!('innerWidth')).value).toBe(820);
    const custom = await guarded.setDevice!({ width: 500, height: 700, mobile: true });
    expect(custom).toMatchObject({ width: 500, height: 700, scale: 1, mobile: false });
    expect(custom.notes!.join(' ')).toMatch(/named device/);
    expect((await guarded.evalScript!('innerWidth')).value).toBe(500);
    expect((await guarded.evalScript!('navigator.maxTouchPoints')).value).toBe(0); // a size of one's own has no touch
    await expect(guarded.setDevice!('No Such Device')).rejects.toThrow(/Unknown device/);

    expect(await guarded.setEmulation!({ colorScheme: 'dark' })).toEqual({ applied: ['colorScheme=dark'], unsupported: [] });
    expect((await guarded.evalScript!("matchMedia('(prefers-color-scheme: dark)').matches")).value).toBe(true);
    await guarded.setEmulation!({ reducedMotion: true });
    expect((await guarded.evalScript!("[matchMedia('(prefers-color-scheme: dark)').matches, matchMedia('(prefers-reduced-motion: reduce)').matches]")).value).toEqual([true, true]);
    await guarded.setEmulation!({ reducedMotion: false });
    expect((await guarded.evalScript!("matchMedia('(prefers-reduced-motion: reduce)').matches")).value).toBe(false);
    await guarded.setEmulation!({ geolocation: { latitude: 21.3, longitude: -157.8 } });
    await guarded.setEmulation!({ offline: true });
    expect((await guarded.evalScript!('navigator.onLine')).value).toBe(false);
    await guarded.setEmulation!({ offline: false });
    expect((await guarded.evalScript!('navigator.onLine')).value).toBe(true);
  }, 120_000);
});
