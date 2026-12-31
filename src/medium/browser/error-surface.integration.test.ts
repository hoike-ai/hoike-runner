import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { noErrorSurface } from '../../core/structural-invariants.js';
import { createAgentBrowserDriver } from './agent-browser-driver.js';
import { ERROR_SURFACE_CASES } from './error-surface.testkit.js';
import { AB_BIN, closeBrowser, privateAgentBrowserEnv, probeServer, type ProbeServer } from './real-chrome.testkit.js';
import { parseSnapshot, type AgentSnapshotData } from './snapshot.js';

const recorded = JSON.parse(readFileSync(new URL('./fixtures/error-surface.json', import.meta.url), 'utf8')) as Record<string, AgentSnapshotData>;
const cases = Object.entries(ERROR_SURFACE_CASES).map(([name, c], i) => ({ name, path: `/${String(i)}`, ...c }));

describe.skipIf(!AB_BIN)('ui/no-error-surface in a real browser', () => {
  const priv = privateAgentBrowserEnv(); let web: ProbeServer; const session = 'error-surface';
  let d: ReturnType<typeof createAgentBrowserDriver>;
  beforeAll(async () => {
    web = await probeServer(Object.fromEntries(cases.map((c) => [c.path, `${c.title !== undefined ? `<title>${c.title}</title>` : ''}${c.html}`])));
    d = createAgentBrowserDriver(session, { binary: AB_BIN!, env: priv.env });
  }, 60_000);
  afterAll(async () => { await closeBrowser(d, { session, dir: priv.dir }); await web.close(); priv.cleanup(); }, 60_000);

  it.each(cases)('$name', async ({ name, path, title, says }) => {
    await d.open(web.origin + path);
    const page = await d.snapshot();
    const found = noErrorSurface.check(page, {});
    if (says === undefined) expect(found).toBeNull();
    else expect(found?.message).toContain(`"${says}`);
    // What the unit test reads is still what the browser says.
    const kept = parseSnapshot(recorded[name]!, page.url, title);
    expect({ messages: page.messages, dialogs: page.dialogs, text: page.text }).toEqual({ messages: kept.messages, dialogs: kept.dialogs, text: kept.text });
  }, 60_000);
});
