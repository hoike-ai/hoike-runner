import { describe, it, expect, afterAll, beforeAll } from 'vitest';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { Server } from 'node:http';
import { AgentBrowserDriver } from './agent-browser-driver.js';
import { AgentBrowserCli } from './cli.js';

// Opt-in: a real agent-browser (0.27.0) and Chrome. The page logs, warns, errors and throws; its button fetches with an
// Authorization header and a ?token=, POSTs a body that the server answers with a 500, and requests a missing path.
//   HOIKE_AB_BIN=/path/to/agent-browser CHROME_PATH=/path/to/chrome pnpm vitest run src/medium/browser/bug-replay.integration.test.ts
const BIN = process.env['HOIKE_AB_BIN'];
const SERVER = join(import.meta.dirname, '..', '..', '..', 'test', 'fixtures', 'bug-replay', 'server.mjs');
const SECRETS = ['TOPSECRET', 'hunter2', 'abc123', 'SECRET123'];

describe.skipIf(!BIN)('begin/end observation against a real browser', () => {
  let server: Server | undefined;
  let port = 0;
  const driver = new AgentBrowserDriver({ cli: new AgentBrowserCli({ session: `br-it-${String(process.pid)}`, ...(BIN ? { binary: BIN } : {}) }) });

  beforeAll(async () => {
    const mod = (await import(pathToFileURL(SERVER).toString())) as { startFixtureServer: () => Promise<{ server: Server; port: number }> };
    ({ server, port } = await mod.startFixtureServer());
  });
  afterAll(async () => {
    await driver.close().catch(() => undefined);
    server?.close();
  });

  it('records the click\'s console and network, scrubbed, and leaves no HAR behind', async () => {
    await driver.open(`http://127.0.0.1:${String(port)}/`);
    const snap = await driver.snapshot();
    const button = snap.elements.find((e) => e.role === 'button' && e.name === 'Save');
    expect(button).toBeDefined();

    await driver.beginObservation();
    await driver.dispatch({ kind: 'click', target: { ref: button!.ref } });
    await new Promise((r) => setTimeout(r, 800)); // the fetches and the timer-thrown error
    const obs = await driver.endObservation();

    const byPath = (p: string) => obs.network.find((n) => n.url.includes(p));
    expect(byPath('/api/ok')).toMatchObject({ method: 'GET', status: 200, failed: false });
    expect(byPath('/api/ok')!.url).toContain('token=…');
    expect(byPath('/api/ok')!.url).toContain('x=1');
    expect(byPath('/api/save')).toMatchObject({ method: 'POST', status: 500, failed: true });
    expect(byPath('/missing.png')).toMatchObject({ status: 404, failed: true });
    expect(obs.network.every((n) => n.startMs >= 0 && (n.durationMs ?? 0) >= 0)).toBe(true);

    expect(obs.console.some((c) => c.level === 'warning' && c.text === 'careful on click')).toBe(true);
    expect(obs.console.find((c) => c.level === 'error')?.text).toBe('save failed Bearer [redacted]');
    expect(obs.console.some((c) => c.text === 'plain error')).toBe(false); // logged on load, before begin: drained
    const page = obs.console.find((c) => c.level === 'pageerror');
    expect(page?.text).toContain('boom');
    expect(page?.text).not.toContain('SECRET123');
    for (const s of SECRETS) expect(JSON.stringify(obs), s).not.toContain(s);

    // The next step starts clean: nothing from this one is left in the buffers.
    await driver.beginObservation();
    const quiet = await driver.endObservation();
    expect(quiet.console).toEqual([]);
    expect(quiet.network).toEqual([]);
  }, 120_000);
});
