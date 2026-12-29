import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createAgentBrowserDriver } from './agent-browser-driver.js';
import { AgentBrowserCli, defaultExec } from './cli.js';
import { directExec } from './direct.js';
import { closeBrowser, privateAgentBrowserEnv, probeServer, sleep, type ProbeServer } from './real-chrome.testkit.js';
import { descendantsOf, listProcesses, processRunning } from './session-kill.js';

// Opt-in: a real agent-browser (0.45.1) and Chrome against a local HTTP server.
//   HOIKE_AB_BIN=/path/to/agent-browser pnpm vitest run src/medium/browser/direct.integration.test.ts
// What it proves: the direct way answers what the command line answers, to the letter; and when Chrome, or the daemon with it, is killed mid-session, the browser that
// takes its place still has the init script (the request guard) on every page.
const BIN = process.env['HOIKE_AB_BIN'];
const PAGE = '<!doctype html><title>probe</title><main><h1 id="h">probe</h1><input id="name" value="Kai"><a id="a" href="/second">next</a></main>';

describe.skipIf(!BIN)('the direct way to agent-browser, in a real browser (opt-in)', () => {
  const session = `direct-it-${String(process.pid)}`;
  const priv = privateAgentBrowserEnv();
  let server: ProbeServer;
  let driver: ReturnType<typeof createAgentBrowserDriver> | undefined;
  const probe = (): AgentBrowserCli => new AgentBrowserCli({ session, binary: BIN!, env: priv.env });
  const write = async (): Promise<string> =>
    (await probe().run<{ result: string }>(['eval', `fetch('/api/x', { method: 'POST' }).then((r) => 'ok ' + r.status).catch((e) => 'blocked: ' + e.message)`])).result;
  const daemonPid = (): number => Number.parseInt(readFileSync(join(priv.dir, `${session}.pid`), 'utf8').trim(), 10);

  beforeAll(async () => {
    server = await probeServer({ '/': PAGE, '/second': PAGE });
    driver = createAgentBrowserDriver(session, { binary: BIN!, env: priv.env, requestGuard: { origins: [server.origin], blockUnsafe: true, allowUnsafePaths: [], deniedProcedures: [], deniedPaths: [] } });
    await driver.open(`${server.origin}/`);
  }, 120_000);
  afterAll(async () => {
    await closeBrowser(driver, { session, dir: priv.dir });
    await server?.close();
    priv.cleanup();
  }, 60_000);

  /** An answer without what differs from call to call. */
  const said = (text: string): unknown => JSON.parse(text, (k, v: unknown) => (k === 'lifecycle' || k === 'targetId' ? undefined : v));

  it('answers every read a step makes exactly as the command line does', async () => {
    const direct = directExec(defaultExec);
    const reads = [['get', 'title'], ['get', 'url'], ['get', 'text', '#h'], ['get', 'value', '#name'], ['get', 'attr', '#a', 'href'], ['is', 'visible', '#h'], ['get', 'count', 'main'], ['get', 'text', '#missing']];
    for (const r of reads) {
      const args = ['--json', '--session', session, ...r];
      const viaCli = await defaultExec(BIN!, args, { timeoutMs: 20_000, env: { ...priv.env, HOIKE_AGENT_BROWSER_DIRECT: '0' } });
      const viaSocket = await direct(BIN!, args, { timeoutMs: 20_000, env: priv.env });
      expect({ r, exit: viaSocket.exitCode, out: said(viaSocket.stdout) }).toEqual({ r, exit: viaCli.exitCode, out: said(viaCli.stdout) });
    }
    const batch = JSON.stringify([['get', 'title'], ['get', 'text', '#missing'], ['get', 'url']]);
    const args = ['--json', '--session', session, 'batch'];
    const viaCli = await defaultExec(BIN!, args, { timeoutMs: 20_000, env: priv.env, input: batch });
    const viaSocket = await direct(BIN!, args, { timeoutMs: 20_000, env: priv.env, input: batch });
    expect(said(viaSocket.stdout)).toEqual(said(viaCli.stdout));
    expect(viaSocket.exitCode).toBe(viaCli.exitCode);
  }, 120_000);

  it('the guard holds after Chrome is killed under its daemon', async () => {
    expect(await write()).toMatch(/^blocked/);
    const pid = daemonPid();
    const chrome = descendantsOf(pid, await listProcesses()).filter((p) => /chrom/i.test(p.command));
    expect(chrome.length).toBeGreaterThan(0);
    for (const p of chrome) { try { process.kill(p.pid, 'SIGKILL'); } catch { /* gone */ } }
    await sleep(500);
    // The next step either finds a new Chrome the daemon started, with the options it was started with, or a new daemon the command line started.
    await driver!.open(`${server.origin}/second`).catch(async () => { await driver!.open(`${server.origin}/second`); });
    expect(await write()).toMatch(/^blocked/);
    expect(server.hits.filter((h) => h.startsWith('POST'))).toEqual([]);
  }, 120_000);

  it('the guard holds after the daemon itself is killed: the command line starts the next one, with the init script', async () => {
    const pid = daemonPid();
    for (const p of [...descendantsOf(pid, await listProcesses()).map((d) => d.pid), pid]) { try { process.kill(p, 'SIGKILL'); } catch { /* gone */ } }
    for (let i = 0; i < 40 && (await processRunning(pid)); i++) await sleep(100);
    await driver!.open(`${server.origin}/`);
    expect(daemonPid()).not.toBe(pid);
    expect(await write()).toMatch(/^blocked/);
    expect(server.hits.filter((h) => h.startsWith('POST'))).toEqual([]);
  }, 120_000);
});
