import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createAgentBrowserDriver } from '../medium/browser/agent-browser-driver.js';
import { AB_BIN, closeBrowser, privateAgentBrowserEnv, probeServer, type ProbeServer } from '../medium/browser/real-chrome.testkit.js';
import { createLocalServer } from './server.js';

// Opt-in: Claude's tools driving a real agent-browser and Chrome on a page served from 127.0.0.1, with nothing of Hoʻike's configured.
//   HOIKE_AB_BIN=/path/to/agent-browser pnpm vitest run src/local/server.integration.test.ts

describe.skipIf(!AB_BIN)('Claude\'s tools in a real browser', () => {
  const priv = privateAgentBrowserEnv();
  const made: Array<{ session: string; driver: ReturnType<typeof createAgentBrowserDriver> }> = [];
  let app: ProbeServer;
  let dir: string;
  let call: (name: string, args?: Record<string, unknown>) => Promise<{ text: string; isError: boolean }>;
  let stop: () => Promise<void>;

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'hoike-local-real-'));
    app = await probeServer({
      '/': '<!doctype html><title>Books</title><main><h1>Books</h1><label>Search <input id="q"></label><a href="/book">Dune</a><button onclick="fetch(\'/api/save\',{method:\'POST\'}).catch(()=>0)">Save</button></main>',
      '/book': '<!doctype html><title>Dune</title><main><h1>Dune</h1><p>A desert planet</p><a href="/">Home</a></main>',
    });
    const { server, shutdown } = createLocalServer({
      dir: join(dir, '.hoike'), version: '0.0.0-test', env: priv.env, settingsFile: join(dir, 'settings.json'),
      session: { createDriver: (session, o) => { const driver = createAgentBrowserDriver(session, { binary: AB_BIN!, env: o.env, initScript: o.initScript }); made.push({ session, driver }); return driver; } },
    });
    const client = new Client({ name: 'test', version: '1' }, { capabilities: {} });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(a), client.connect(b)]);
    stop = async () => { await shutdown(); await client.close(); };
    call = async (name, args = {}) => {
      const r = await client.callTool({ name, arguments: args });
      return { text: (r.content as Array<{ type: string; text?: string }>).filter((c) => c.type === 'text').map((c) => c.text).join('\n'), isError: r.isError === true };
    };
  }, 60_000);
  afterAll(async () => {
    await stop?.();
    for (const m of made) await closeBrowser(m.driver, { session: m.session, dir: priv.dir });
    await app?.close();
    priv.cleanup();
    rmSync(dir, { recursive: true, force: true });
  }, 60_000);

  it('records three steps, saves, replays, and reports; a write never reaches the app', async () => {
    const url = `${app.origin.replace('127.0.0.1', 'localhost')}/`;
    expect((await call('open', { url })).isError).toBe(false);
    expect((await call('act', { steps: [{ event: { kind: 'fill', payload: 'sand' }, targetName: 'Search' }] })).text).toMatch(/worked/);
    expect((await call('act', { steps: [{ event: { kind: 'click' }, targetName: 'Save' }] })).text).toMatch(/refused|worked|FAILED/);
    expect(app.hits.filter((h) => h.startsWith('POST'))).toEqual([]);
    expect((await call('act', { steps: [{ event: { kind: 'click' }, targetName: 'Dune' }] })).text).toContain('A desert planet');
    await call('check', { story: { narrative: 'Look at a book', doneWhen: [{ kind: 'text', contains: 'desert' }] } });
    expect((await call('save_journey', { name: 'Find Dune' })).isError).toBe(false);
    await call('close');
    const r = await call('replay', { name: 'find-dune' });
    expect(r.text).toMatch(/^Passed/);
    const runs = readdirSync(join(dir, '.hoike', 'runs'));
    const run = join(dir, '.hoike', 'runs', runs[0]!);
    expect(JSON.parse(readFileSync(join(run, 'result.json'), 'utf8')).status).toBe('passed');
    expect(readdirSync(run).filter((f) => /\.(png|jpg)$/.test(f)).length).toBeGreaterThan(0);
    expect(readFileSync(join(run, 'report.html'), 'utf8')).toContain('Find Dune');
  }, 120_000);
});
