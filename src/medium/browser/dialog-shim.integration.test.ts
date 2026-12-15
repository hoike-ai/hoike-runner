import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createAgentBrowserDriver } from './agent-browser-driver.js';
import { AB_BIN, closeBrowser, privateAgentBrowserEnv, probeServer, type ProbeServer } from './real-chrome.testkit.js';
import type { BrowserDriver } from '../../core/driver.js';

// I16, opt-in: a real agent-browser (0.27.0) and Chrome against a local server. A page that calls `confirm()` never blocks the browser: the default answer
// is dismiss, `dialog: "accept"` accepts, the shim reports what it answered, and a dialog raised before any page script, in an iframe, or from a
// beforeunload handler never holds the page either.
//   HOIKE_AB_BIN=/path/to/agent-browser pnpm vitest run src/medium/browser/dialog-shim.integration.test.ts

const PAGES: Record<string, string> = {
  '/confirm': `<!doctype html><title>start</title><main><h1>confirm page</h1>
    <button id="del" onclick="document.title = 'confirm:' + String(confirm('Delete this study?'))">Delete</button>
    <button id="ask" onclick="document.title = 'prompt:' + String(prompt('Name?', 'dflt'))">Ask</button>
    <button id="tell" onclick="alert('Saved!'); document.title = 'alerted'">Tell</button>
    <button id="prt" onclick="window.print(); document.title = 'printed'">Print</button></main>`,
  '/onload': `<!doctype html><title>x</title><script>document.title = 'onload:' + String(confirm('Leave this on load?'));</script><h1>onload</h1>`,
  '/quiet': `<!doctype html><title>q</title><script>console.info = function () {}; console.log = function () {}; console.error = function () {};</script><button id="b" onclick="document.title = 'quiet:' + String(confirm('quiet?'))">Go</button>`,
  '/frame': `<!doctype html><title>f</title><h1>frame page</h1><iframe id="fr" srcdoc="<button id='ib' onclick='parent.document.title = String(confirm(&quot;In a frame?&quot;))'>Inner</button>"></iframe>`,
  '/leave': `<!doctype html><title>leave</title><input id="i"><h1>leave page</h1><script>addEventListener('beforeunload', function (e) { e.preventDefault(); e.returnValue = 'Unsaved changes'; });</script>`,
  '/after': `<!doctype html><title>after</title><h1>after</h1>`,
};

describe.skipIf(!AB_BIN)('the dialog shim in a real browser', () => {
  const priv = privateAgentBrowserEnv();
  const session = `dsh-${String(process.pid)}`;
  let server: ProbeServer;
  let driver: BrowserDriver & { setDialogPolicy(a: unknown): Promise<void> };

  beforeAll(async () => {
    server = await probeServer(PAGES);
    driver = createAgentBrowserDriver(session, { binary: AB_BIN!, env: priv.env }) as never;
  });
  // Closed whatever the tests did, a failed one included: nothing is left running after this file.
  afterAll(async () => {
    await closeBrowser(driver as BrowserDriver | undefined, { session, dir: priv.dir });
    await (server as ProbeServer | undefined)?.close().catch(() => undefined);
    priv.cleanup();
  });

  const click = async (name: string): Promise<void> => {
    const snap = await driver.snapshot();
    const el = snap.elements.find((e) => e.name === name);
    expect(el, `a "${name}" element`).toBeDefined();
    await driver.dispatch({ kind: 'click', target: { ref: el!.ref } });
  };
  const title = async (): Promise<string> => (await driver.inspect!({ what: 'title' })).value as string;
  /** One step's worth of observation around `act`. */
  const observed = async (act: () => Promise<void>): Promise<NonNullable<Awaited<ReturnType<NonNullable<BrowserDriver['endObservation']>>>>> => {
    await driver.beginObservation!();
    await act();
    return driver.endObservation!();
  };

  it('a confirm opened by a click is dismissed at once, the browser keeps answering, and the step sees what was answered (opt-in)', async () => {
    await driver.open(`${server.origin}/confirm`);
    const started = Date.now();
    const obs = await observed(() => click('Delete'));
    expect(Date.now() - started).toBeLessThan(10_000); // without the shim this click never returns
    expect(await title()).toBe('confirm:false');
    expect(obs.dialogs).toEqual([{ type: 'confirm', message: 'Delete this study?', answer: 'dismiss' }]);
    expect(obs.console.some((c) => c.text.includes('hoike-dialog'))).toBe(false); // Hoʻike's line, not the app's console
    // A step that raised nothing reports an empty list: "no dialog" is known.
    expect((await observed(async () => undefined)).dialogs).toEqual([]);
  }, 120_000);

  it('a step can accept a confirm, answer a prompt with its text or its default, and go back to dismissing (opt-in)', async () => {
    await driver.open(`${server.origin}/confirm`);
    await driver.setDialogPolicy('accept');
    let obs = await observed(() => click('Delete'));
    expect(await title()).toBe('confirm:true');
    expect(obs.dialogs).toEqual([{ type: 'confirm', message: 'Delete this study?', answer: 'accept' }]);
    obs = await observed(() => click('Ask'));
    expect(await title()).toBe('prompt:dflt'); // accepted with the prompt's own default value
    expect(obs.dialogs).toEqual([{ type: 'prompt', message: 'Name?', answer: 'accept' }]);
    await driver.setDialogPolicy({ accept: true, text: 'Ruth' });
    obs = await observed(() => click('Ask'));
    expect(await title()).toBe('prompt:Ruth');
    expect(obs.dialogs).toEqual([{ type: 'prompt', message: 'Name?', answer: 'accept', answered: true }]); // that an answer was typed, never what it was
    await driver.setDialogPolicy(undefined);
    obs = await observed(() => click('Ask'));
    expect(await title()).toBe('prompt:null');
    expect(obs.dialogs).toEqual([{ type: 'prompt', message: 'Name?', answer: 'dismiss' }]);
  }, 120_000);

  it('an alert is accepted and a print is ignored, each reported (opt-in)', async () => {
    await driver.open(`${server.origin}/confirm`);
    let obs = await observed(() => click('Tell'));
    expect(await title()).toBe('alerted');
    expect(obs.dialogs).toEqual([{ type: 'alert', message: 'Saved!', answer: 'none' }]);
    obs = await observed(() => click('Print'));
    expect(await title()).toBe('printed');
    expect(obs.dialogs).toEqual([{ type: 'print', message: '', answer: 'none' }]);
  }, 120_000);

  it('a confirm raised while the page loads, before any of its own script, never holds the open (opt-in)', async () => {
    const started = Date.now();
    const obs = await observed(() => driver.open(`${server.origin}/onload`));
    expect(Date.now() - started).toBeLessThan(15_000);
    expect(await title()).toBe('onload:false');
    expect(obs.dialogs).toEqual([{ type: 'confirm', message: 'Leave this on load?', answer: 'dismiss' }]);
  }, 120_000);

  it('a page that silences its own console cannot silence the report (opt-in)', async () => {
    await driver.open(`${server.origin}/quiet`);
    const obs = await observed(() => click('Go'));
    expect(await title()).toBe('quiet:false');
    expect(obs.dialogs).toEqual([{ type: 'confirm', message: 'quiet?', answer: 'dismiss' }]);
  }, 120_000);

  it('a confirm inside an iframe is answered too (opt-in)', async () => {
    await driver.open(`${server.origin}/frame`);
    const started = Date.now();
    await driver.dispatch({ kind: 'navigate', payload: `${server.origin}/frame` }).catch(() => undefined);
    // The frame's button is reached by script from the top page: a click inside a frame is outside the snapshot's reach.
    const obs = await observed(async () => { await driver.evalScript!("document.getElementById('fr').contentDocument.getElementById('ib').click(); 'clicked'"); });
    expect(Date.now() - started).toBeLessThan(20_000);
    expect(obs.dialogs).toEqual([{ type: 'confirm', message: 'In a frame?', answer: 'dismiss' }]);
  }, 120_000);

  it('a beforeunload prompt is neutralised: the page is left, the handler still ran, the step sees it (opt-in)', async () => {
    await driver.open(`${server.origin}/leave`);
    await click('i').catch(() => undefined); // user activation on the page, so Chrome would honour the prompt
    await driver.evalScript!("document.getElementById('i').focus(); 'focused'");
    const started = Date.now();
    const obs = await observed(() => driver.open(`${server.origin}/after`));
    expect(Date.now() - started).toBeLessThan(15_000);
    expect(await title()).toBe('after');
    expect(obs.dialogs).toEqual([{ type: 'beforeunload', message: 'Unsaved changes', answer: 'leave' }]);
  }, 120_000);
});
