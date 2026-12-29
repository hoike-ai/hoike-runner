import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createAgentBrowserDriver } from './agent-browser-driver.js';
import { AgentBrowserCli, BrowserClosedError, BrowserStuckError } from './cli.js';
import { AB_BIN, closeBrowser, privateAgentBrowserEnv, probeServer, sleep, type ProbeServer } from './real-chrome.testkit.js';
import { processRunning } from './session-kill.js';

// I17, opt-in: a dialog the shim never saw is not left to hold the browser. A confirm in a cross-site iframe is one (measured on Chrome 158 with agent-browser
// 0.27.0: the init script runs in the page and its same-site frames, not in an out-of-process frame), and it holds the daemon inside its command. The daemon
// answers nothing meanwhile (not `dialog dismiss`, not `close`), so the watchdog ends it: after 8 s of silence it tries a dismiss from outside, after 5 s more it
// closes the browser (close, then a kill of the process tree) and the command fails. Nobody saw the dialog,
// so the reason is `page_not_answering`, unless the dismiss from outside found one.
//   HOIKE_AB_BIN=/path/to/agent-browser pnpm vitest run src/medium/browser/dialog-watchdog.integration.test.ts

// A killed daemon that nobody has collected is a zombie, and signal 0 still finds it: ask whether it RUNS.
const pidAlive = processRunning;

describe.skipIf(!AB_BIN)('the dialog watchdog in a real browser', () => {
  const priv = privateAgentBrowserEnv();
  let outer: ProbeServer;
  let inner: ProbeServer;
  beforeAll(async () => {
    inner = await probeServer({ '/inner': `<!doctype html><title>inner</title><script>var r = confirm('from a frame in another site'); document.title = 'inner:' + r;</script><h1>inner</h1>` });
    // `localhost` and `127.0.0.1` are different sites, so the frame is out of process.
    outer = await probeServer({ '/outer': `<!doctype html><title>outer</title><h1>outer</h1><iframe src="http://localhost:${new URL(inner.origin).port}/inner"></iframe>`, '/plain': '<!doctype html><title>plain</title><h1>plain</h1>' });
  });
  afterAll(async () => {
    await outer.close();
    await inner.close();
    priv.cleanup();
  });

  it('closes the browser and ends the step, and nothing is left running (opt-in)', async () => {
    const session = `wd-${String(process.pid)}`;
    const driver = createAgentBrowserDriver(session, { binary: AB_BIN!, env: priv.env, load: () => ({ load: 1, processors: 10 }) });
    try {
      await driver.open(`${outer.origin}/plain`); // starts the browser
      const pid = Number(readFileSync(join(priv.dir, `${session}.pid`), 'utf8').trim());
      expect(await pidAlive(pid)).toBe(true);
      // The frame's confirm holds the open until agent-browser's own timeout (about 25 s); the page may then be left holding the dialog.
      await driver.open(`${outer.origin}/outer`).catch(() => undefined);
      const started = Date.now();
      const failure = await driver.snapshot().then(() => undefined, (e: unknown) => e);
      const took = Date.now() - started;
      // Either the snapshot answered (the daemon was free after its own timeout) or the watchdog ended it; if it ended it, it did so in 8 s + 5 s.
      if (failure !== undefined) {
        expect(failure).toBeInstanceOf(BrowserStuckError);
        expect((failure as Error).message).toMatch(/^(page_not_answering|native_dialog_unhandled):/);
        expect(took).toBeGreaterThan(7_000);
        expect(took).toBeLessThan(16_000);
        // No later command runs: `close` for a session with no daemon would start one.
        await expect(driver.snapshot()).rejects.toBeInstanceOf(BrowserClosedError);
        await driver.close(); // waits for the close and the kill that the watchdog started, and starts nothing
        expect(await pidAlive(pid)).toBe(false); // the daemon is gone
        expect(existsSync(join(priv.dir, `${session}.pid`))).toBe(false); // and so are its files, so the next command starts clean
        // The adapter's own command line (a fixture's page API, a teardown) is built with the session's name and nothing else. It must refuse to run: a command for a session
        // with no daemon starts a daemon and a Chrome with no request guard and no dialog shim, which nothing would close.
        const adapter = new AgentBrowserCli({ session, binary: AB_BIN!, env: priv.env });
        await expect(adapter.run(['open', `${outer.origin}/plain`])).rejects.toBeInstanceOf(BrowserClosedError);
        await expect(adapter.run(['get', 'url'])).rejects.toBeInstanceOf(BrowserClosedError);
        expect(existsSync(join(priv.dir, `${session}.pid`))).toBe(false); // still no daemon: nothing was started
      }
    } finally {
      await closeBrowser(driver, { session, dir: priv.dir }); // whatever the assertions did
    }
  }, 120_000);

  it('forceClose closes a browser that a native dialog holds, and kills it when close does not answer (opt-in)', async () => {
    const session = `fc-${String(process.pid)}`;
    const driver = createAgentBrowserDriver(session, { binary: AB_BIN!, env: priv.env, watchdog: false });
    try {
      await driver.open(`${outer.origin}/plain`);
      const pid = Number(readFileSync(join(priv.dir, `${session}.pid`), 'utf8').trim());
      // A confirm raised through a raw `eval` of a native function the shim does not see: a frame-less way to hold the daemon is the cross-site frame again.
      const held = driver.open(`${outer.origin}/outer`).then(() => 'answered', (e: unknown) => e);
      await sleep(3_000); // the open is now held by the frame's dialog
      const started = Date.now();
      const result = await driver.forceClose!('cancelled_by_close');
      expect(Date.now() - started).toBeLessThan(12_000);
      expect(['closed', 'killed']).toContain(result.how);
      expect(await pidAlive(pid)).toBe(false);
      const outcome = await held; // the call that was waiting is released
      expect(outcome === 'answered' || outcome instanceof BrowserClosedError).toBe(true);
      await expect(driver.snapshot()).rejects.toMatchObject({ reason: 'cancelled_by_close' });
    } finally {
      await closeBrowser(driver, { session, dir: priv.dir }); // whatever the assertions did
    }
  }, 120_000);

  it('closeBrowser, which every real-Chrome test ends with, leaves nothing running even when the daemon is held by a dialog and a plain close does not free it (opt-in)', async () => {
    const session = `cb-${String(process.pid)}`;
    const driver = createAgentBrowserDriver(session, { binary: AB_BIN!, env: priv.env, watchdog: false });
    let pid = 0;
    try {
      await driver.open(`${outer.origin}/plain`);
      pid = Number(readFileSync(join(priv.dir, `${session}.pid`), 'utf8').trim());
      void driver.open(`${outer.origin}/outer`).catch(() => undefined); // held by the frame's dialog: the daemon answers nothing
      await sleep(3_000);
      expect(await pidAlive(pid)).toBe(true);
    } finally {
      await closeBrowser(driver, { session, dir: priv.dir });
    }
    expect(await pidAlive(pid)).toBe(false);
  }, 120_000);
});
