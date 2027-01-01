import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { BrowserDriver } from '../../core/driver.js';
import { measureScreen } from '../../review/measure/screen.js';
import { createAgentBrowserDriver } from './agent-browser-driver.js';
import { AB_BIN, closeBrowser, privateAgentBrowserEnv, probeServer, type ProbeServer } from './real-chrome.testkit.js';

// Opt-in: a full capture in a real Chrome must leave the page's styles as it found them. The box probe's second pass (for elements a hit test skips,
// here a `pointer-events: none` button) adds a sheet that makes everything hit-testable; left on the page, a layer that lets clicks through would catch them.
//   HOIKE_AB_BIN=/path/to/agent-browser pnpm vitest run box-probe.integration

const PAGE = `<!doctype html><title>Taps</title><style>
  body{margin:0} button{position:absolute;left:20px;width:120px;height:40px}
  #save{top:20px} #off{top:100px;pointer-events:none} #veil{position:fixed;inset:0;pointer-events:none;background:rgba(0,0,0,.1)}
</style>
<button id="save" onclick="document.title='saved'">Save</button><button id="off">Off</button><div id="veil"></div>
<script>const own = new CSSStyleSheet(); own.replaceSync('body{color:#111}'); document.adoptedStyleSheets = [own]; window.own = own;</script>`;

const STATE = `(function(){
  var r = document.getElementById('save').getBoundingClientRect();
  return { sheets: document.adoptedStyleSheets.length, own: document.adoptedStyleSheets[0] === window.own,
    veil: getComputedStyle(document.getElementById('veil')).pointerEvents, off: getComputedStyle(document.getElementById('off')).pointerEvents,
    atSave: document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2).id };
})()`;

describe.skipIf(!AB_BIN)('a full capture leaves the page as it was', () => {
  const priv = privateAgentBrowserEnv();
  const session = `boxprobe-${String(process.pid)}`;
  let server: ProbeServer;
  let driver: BrowserDriver;

  beforeAll(async () => {
    server = await probeServer({ '/': PAGE });
    driver = createAgentBrowserDriver(session, { binary: AB_BIN!, env: priv.env });
  }, 60_000);
  afterAll(async () => { await closeBrowser(driver, { session, dir: priv.dir }); await server.close(); priv.cleanup(); }, 60_000);

  const state = async (): Promise<unknown> => {
    const [got] = await driver.reviewBatch!([{ kind: 'eval', script: STATE }]);
    return got?.ok === true ? got.value : got;
  };

  it('adds no style sheet, keeps the page\'s own, and a click still goes through the layer', async () => {
    await driver.open(`${server.origin}/`);
    const before = await state();
    expect(before).toEqual({ sheets: 1, own: true, veil: 'none', off: 'none', atSave: 'save' });

    const snapshot = await driver.snapshot();
    const got = await measureScreen(driver, { device: { name: 'laptop', width: 1280, height: 720, scale: 1, touch: false }, snapshot });
    // The button a hit test skips has its box: the second pass ran.
    expect(got?.elements.map((e) => e.name)).toEqual(expect.arrayContaining(['Save', 'Off']));

    expect(await state()).toEqual(before);
    const save = (await driver.snapshot()).elements.find((e) => e.name === 'Save')!;
    await driver.dispatch({ kind: 'click', target: { ref: save.ref } });
    expect(await driver.reviewBatch!([{ kind: 'eval', script: 'document.title' }])).toMatchObject([{ ok: true, value: 'saved' }]);
  }, 120_000);
});
