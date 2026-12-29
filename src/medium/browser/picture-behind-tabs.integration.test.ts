import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createAgentBrowserDriver } from './agent-browser-driver.js';
import { AB_BIN, closeBrowser, privateAgentBrowserEnv, probeServer, sleep, type ProbeServer } from './real-chrome.testkit.js';

// Tabs that pages opened stand in front of the one the browser is on. A page there that moves on by itself is still drawn for a picture, and keeps its refs.
//   HOIKE_AB_BIN=<agent-browser 0.45.1> npx vitest run src/medium/browser/picture-behind-tabs.integration.test.ts
describe.skipIf(!AB_BIN)('a picture of a page behind other tabs', () => {
  const priv = privateAgentBrowserEnv();
  const session = `behind-${String(process.pid)}`;
  let server: ProbeServer;
  let driver: ReturnType<typeof createAgentBrowserDriver>;
  beforeAll(async () => {
    server = await probeServer({
      '/opens': `<h1>Opens</h1><script>onload=()=>window.open('/child','_blank','noopener')</script>`, '/child': '<h1>Child</h1>',
      '/moves': `<h1>Moves</h1><script>onload=()=>setTimeout(()=>{location.href='/plain'},200)</script>`, '/plain': '<h1>Plain</h1><button>Go</button>',
    });
    driver = createAgentBrowserDriver(session, { binary: AB_BIN!, env: priv.env });
  });
  afterAll(async () => { await closeBrowser(driver, { session, dir: priv.dir }); await server.close(); priv.cleanup(); }, 60_000);

  it('is taken every time, with the boxes of its refs', async () => {
    for (let i = 0; i < 2; i++) { await driver.open(`${server.origin}/opens`); await sleep(500); }
    expect((await driver.tabs!()).length).toBeGreaterThan(1);
    for (let i = 0; i < 5; i++) {
      await driver.open(`${server.origin}/moves`);
      await sleep(150 + i * 60);
      expect((await driver.screenshot!()).bytes.length).toBeGreaterThan(1000);
    }
    const go = (await driver.snapshot()).elements.find((e) => e.name === 'Go')!;
    expect((await driver.elementBoxes!()).byRef[go.ref]?.name).toBe('Go');
    await driver.dispatch({ kind: 'click', target: { ref: go.ref } });
  }, 60_000);
});
