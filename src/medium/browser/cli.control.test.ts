import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AgentBrowserCli, BrowserClosedError, MAX_GRACE_MS, NativeDialogUnhandledError, PageNotAnsweringError, SessionControl, graceFor, WATCHED_VERBS, batchAllowanceMs, registerSessionControl, releaseSessionControl, sessionControlFor, type ExecFn, type ExecOptions, type ExecResult } from './cli.js';
import { createAgentBrowserDriver } from './agent-browser-driver.js';

// The session's shared control and the watchdog. Over a fake exec that, like the real one, kills its process when the
// caller's signal fires; time is fake, so 8 s and 5 s cost nothing.

afterEach(() => { vi.useRealTimers(); });

const OK: ExecResult = { stdout: '{"success":true,"data":{"url":"https://x.test/"},"error":null}', exitCode: 0 };

/** A fake agent-browser: each command is held until `release` (or killed by the caller's signal), and every command line is recorded. */
function fakeExec() {
  const calls: Array<{ args: string[]; opts: ExecOptions | undefined }> = [];
  const pending: Array<() => void> = [];
  const hold = { all: true };
  const fn: ExecFn = (_bin, args, opts) => {
    calls.push({ args, opts });
    const verb = args[args.indexOf('--session') + 2];
    if (!hold.all || verb === 'dialog' || verb === 'close') return Promise.resolve(OK);
    return new Promise<ExecResult>((resolve) => {
      pending.push(() => resolve(OK));
      opts?.signal?.addEventListener('abort', () => resolve({ stdout: '', exitCode: 1, aborted: true }));
    });
  };
  return { fn, calls, release: () => { for (const p of pending.splice(0)) p(); }, hold };
}

describe('SessionControl', () => {
  it('kills the commands in flight when the session is shut down, and refuses every command after', async () => {
    const control = new SessionControl();
    const x = fakeExec();
    const cli = new AgentBrowserCli({ session: 's', exec: x.fn, control });
    const running = cli.run(['snapshot']);
    const outcome = running.then(() => undefined, (e: unknown) => e);
    await vi.waitFor(() => expect(x.calls).toHaveLength(1));
    expect(control.shutDown('cancelled_by_close')).toBe(1);
    const err = await outcome;
    expect(err).toBeInstanceOf(BrowserClosedError);
    expect((err as BrowserClosedError).message).toMatch(/^cancelled_by_close:/);
    await expect(cli.run(['snapshot'])).rejects.toMatchObject({ reason: 'cancelled_by_close' });
    expect(x.calls).toHaveLength(1); // nothing was spawned after the shut down: a command for a closed session would start a browser
    await expect(cli.batch([['snapshot']])).rejects.toBeInstanceOf(BrowserClosedError);
    expect(control.shutDown('native_dialog_unhandled')).toBe(0);
    expect(control.closed).toEqual({ reason: 'cancelled_by_close' }); // the first reason stands
  });

  it('is shared by the command lines of one driver: closing through one stops the others', async () => {
    const control = new SessionControl();
    const x = fakeExec();
    const a = new AgentBrowserCli({ session: 's', exec: x.fn, control });
    const b = new AgentBrowserCli({ session: 's', exec: x.fn, control, policy: 'raw' });
    const pending = b.run(['get', 'url']).then(() => undefined, (e: unknown) => e);
    await vi.waitFor(() => expect(x.calls).toHaveLength(1));
    control.shutDown('cancelled_by_close');
    expect(await pending).toBeInstanceOf(BrowserClosedError);
    await expect(a.run(['get', 'url'])).rejects.toBeInstanceOf(BrowserClosedError);
  });

  it('a command line with no control runs as it always did', async () => {
    const x = fakeExec();
    x.hold.all = false;
    const cli = new AgentBrowserCli({ session: 's', exec: x.fn });
    expect(await cli.run(['get', 'url'])).toEqual({ url: 'https://x.test/' });
    expect(x.calls[0]!.opts?.signal).toBeUndefined();
  });
});

describe('the watchdog', () => {
  const setup = (verbs: ReadonlySet<string> = WATCHED_VERBS) => {
    vi.useFakeTimers();
    const control = new SessionControl();
    const x = fakeExec();
    const stuck: Array<{ verb: string; waitedMs: number }> = [];
    const cli = new AgentBrowserCli({
      session: 's', exec: x.fn, control,
      watchdog: { stallMs: 8_000, graceMs: 5_000, verbs, onStuck: async (info) => { stuck.push(info); control.shutDown('native_dialog_unhandled'); } },
    });
    return { cli, x, stuck, control };
  };

  it('does nothing for a command that answers in time', async () => {
    const { cli, x, stuck } = setup();
    const done = cli.run(['snapshot']);
    await vi.advanceTimersByTimeAsync(2_000);
    x.release();
    await done;
    await vi.advanceTimersByTimeAsync(30_000);
    expect(stuck).toEqual([]);
    expect(x.calls.map((c) => c.args[3])).toEqual(['snapshot']); // no dialog command was sent
  });

  it('after 8 s of silence asks for a dismiss from outside, and after 5 s more closes the browser: the command fails native_dialog_unhandled', async () => {
    const { cli, x, stuck } = setup();
    const outcome = cli.run(['click', '@e2']).then(() => undefined, (e: unknown) => e);
    await vi.advanceTimersByTimeAsync(7_999);
    expect(x.calls).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(2);
    expect(x.calls.map((c) => c.args.slice(3, 5))).toEqual([['click', '@e2'], ['dialog', 'dismiss']]); // outside the session's own queue, a process of its own
    expect(x.calls[1]!.opts?.timeoutMs).toBeLessThanOrEqual(3_000);
    expect(stuck).toEqual([]);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(stuck).toEqual([{ verb: 'click', waitedMs: expect.any(Number), reason: 'native_dialog_unhandled' }]); // the browser had a dialog to dismiss
    const err = await outcome;
    expect(err).toBeInstanceOf(NativeDialogUnhandledError);
    expect(err).toBeInstanceOf(BrowserClosedError);
    expect((err as Error).message).toMatch(/^native_dialog_unhandled: 'click' did not answer in 13 s/);
    expect((err as NativeDialogUnhandledError).waitedMs).toBeGreaterThanOrEqual(13_000);
    await expect(cli.run(['snapshot'])).rejects.toMatchObject({ reason: 'native_dialog_unhandled' }); // and nothing runs after
  });

  it('a command that answers during the grace is left alone: the browser is not closed', async () => {
    const { cli, x, stuck } = setup();
    const done = cli.run(['snapshot']);
    await vi.advanceTimersByTimeAsync(10_000); // the dismiss went out
    x.release(); // the daemon was freed by it
    await done;
    await vi.advanceTimersByTimeAsync(30_000);
    expect(stuck).toEqual([]);
  });

  it('does not watch a verb that may legitimately take long: a page load, a wait', async () => {
    const { cli, x, stuck } = setup();
    const slow = cli.run(['open', 'https://x.test/']).then(() => 'done');
    await vi.advanceTimersByTimeAsync(25_000);
    expect(stuck).toEqual([]);
    expect(x.calls).toHaveLength(1);
    x.release();
    expect(await slow).toBe('done');
    expect(WATCHED_VERBS.has('open')).toBe(false);
    expect(WATCHED_VERBS.has('wait')).toBe(false);
    expect(WATCHED_VERBS.has('click')).toBe(true);
  });

  it('watches a batch as one command', async () => {
    const { cli, stuck } = setup();
    const outcome = cli.batch([['snapshot'], ['console', '--clear']]).then(() => undefined, (e: unknown) => e);
    await vi.advanceTimersByTimeAsync(13_100);
    expect(stuck).toEqual([{ verb: 'batch', waitedMs: expect.any(Number), reason: 'native_dialog_unhandled' }]);
    expect(await outcome).toBeInstanceOf(NativeDialogUnhandledError);
  });
});

describe('the watchdog on a busy computer, and what it says', () => {
  /** What `dialog dismiss` says of a page with no dialog (0.27.0), and what the daemon says while something holds it: nothing. */
  const NONE: ExecResult = { stdout: '{"success":false,"data":null,"error":"CDP error (Page.handleJavaScriptDialog): No dialog is showing"}', exitCode: 1 };
  const SILENT: ExecResult = { stdout: '', exitCode: 1, timedOut: true };
  const at = (load: number | undefined, o: { dismiss?: ExecResult; sawDialog?: boolean; tellLoad?: boolean; answersAt?: number } = {}) => {
    vi.useFakeTimers();
    const control = new SessionControl();
    const stuck: string[] = [];
    const calls: Array<{ args: string[]; opts: ExecOptions | undefined }> = [];
    const exec: ExecFn = (_b, args, opts) => {
      calls.push({ args, opts });
      if (args.includes('dialog')) return Promise.resolve(o.dismiss ?? NONE);
      return new Promise<ExecResult>((resolve) => {
        opts?.signal?.addEventListener('abort', () => resolve({ stdout: '', exitCode: 1, aborted: true }));
        setTimeout(() => resolve({ stdout: '', exitCode: 1, timedOut: true }), opts!.timeoutMs); // as the real one: its own limit ends it too
        if (o.answersAt !== undefined) setTimeout(() => resolve(OK), o.answersAt);
      });
    };
    const cli = new AgentBrowserCli({ session: 's', exec, control, watchdog: {
      stallMs: 8_000, graceMs: 5_000, verbs: WATCHED_VERBS, onStuck: async (i) => { stuck.push(i.reason); control.shutDown(i.reason); },
      ...(load !== undefined ? { load: () => ({ load, processors: 10 }) } : {}), ...(o.tellLoad !== undefined ? { tellLoad: o.tellLoad } : {}), sawDialog: () => o.sawDialog === true,
    } });
    return { stuck, calls, outcome: cli.run(['snapshot']).then((v) => v, (e: unknown) => e) };
  };

  it('gives the page longer the more waits for each processor, and never more than 45 s', () => {
    expect([1, 10, 20, 50, 100, 315].map((load) => graceFor(5_000, { load, processors: 10 }))).toEqual([5_000, 5_000, 10_000, 25_000, MAX_GRACE_MS, MAX_GRACE_MS]);
    expect(graceFor(60_000, { load: 20, processors: 10 })).toBe(60_000); // never less than was asked for
  });

  it('a page that answers after 50 s on a very busy computer passes; the command’s own 30 s limit does not cut it short', async () => {
    const { outcome, stuck } = at(296, { answersAt: 50_000 });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(await outcome).toEqual({ url: 'https://x.test/' });
    expect(stuck).toEqual([]);
  });

  it('one that never answers there is closed at 53 s, and the reason says so with the load, and no dialog', async () => {
    const { outcome, stuck } = at(296);
    await vi.advanceTimersByTimeAsync(52_900);
    expect(stuck).toEqual([]);
    await vi.advanceTimersByTimeAsync(200);
    expect(stuck).toEqual(['page_not_answering']);
    const err = await outcome;
    expect(err).toBeInstanceOf(PageNotAnsweringError);
    expect((err as Error).message).toBe("page_not_answering: 'snapshot' did not answer in 53 s: the page stopped answering, so the browser was closed. That computer was very busy: load 296 on 10 processors.");
  });

  it('on a computer that is not busy it is closed at 13 s as before, with no numbers, and still no dialog nobody saw', async () => {
    const { outcome } = at(9, { dismiss: SILENT });
    await vi.advanceTimersByTimeAsync(13_100);
    expect(((await outcome) as Error).message).toBe("page_not_answering: 'snapshot' did not answer in 13 s: the page stopped answering, so the browser was closed");
  });

  it('says a native dialog when the shim reported one, or the browser had one to dismiss', async () => {
    for (const o of [{ sawDialog: true }, { dismiss: OK }]) {
      const { outcome, stuck } = at(9, o);
      await vi.advanceTimersByTimeAsync(13_100);
      expect(await outcome).toBeInstanceOf(NativeDialogUnhandledError);
      expect(stuck).toEqual(['native_dialog_unhandled']);
    }
  });

  it('keeps the numbers to itself where they may not be told, and still waits longer', async () => {
    const { outcome, stuck } = at(296, { tellLoad: false });
    await vi.advanceTimersByTimeAsync(20_000);
    expect(stuck).toEqual([]);
    await vi.advanceTimersByTimeAsync(40_000);
    expect(((await outcome) as Error).message).not.toMatch(/busy|load/);
  });
});

describe('the watchdog does not act on what has answered, and its dismiss belongs to the session', () => {
  const dog = (stall = 8_000, grace = 5_000) => {
    vi.useFakeTimers();
    const control = new SessionControl();
    const stuck: string[] = [];
    const calls: Array<{ args: string[]; opts: ExecOptions | undefined }> = [];
    return { control, stuck, calls, watchdog: { stallMs: stall, graceMs: grace, verbs: WATCHED_VERBS, onStuck: async (i: { verb: string }) => { stuck.push(i.verb); control.shutDown('native_dialog_unhandled'); } } };
  };

  it('a command that answers at the very moment the grace ends is not the browser\'s end: the browser is not closed, and the step passes', async () => {
    const { control, stuck, watchdog, calls } = dog();
    // The command's answer arrives in the same turn of the loop as the grace timer, just ahead of the check that follows the timer.
    const exec: ExecFn = (_b, args, opts) => {
      calls.push({ args, opts });
      if (args.includes('dialog')) return Promise.resolve(OK);
      return new Promise<ExecResult>((resolve) => { setTimeout(() => setImmediate(() => resolve(OK)), 12_999); });
    };
    const cli = new AgentBrowserCli({ session: 's', exec, control, watchdog });
    const result = cli.run(['snapshot']).then((v) => ({ ok: v }), (e: unknown) => ({ failed: e }));
    await vi.advanceTimersByTimeAsync(20_000);
    expect(await result).toEqual({ ok: { url: 'https://x.test/' } });
    expect(stuck).toEqual([]);
    expect(control.closed).toBeUndefined();
  });

  it('the out-of-band dismiss is one of the session\'s commands: a close of the session inside its window kills it, so it cannot start a daemon behind the close', async () => {
    const { control, watchdog, calls } = dog();
    const signals: AbortSignal[] = [];
    const exec: ExecFn = (_b, args, opts) => {
      calls.push({ args, opts });
      if (args.includes('dialog')) {
        if (opts?.signal) signals.push(opts.signal);
        return new Promise<ExecResult>((resolve) => { opts?.signal?.addEventListener('abort', () => resolve({ stdout: '', exitCode: 1, aborted: true })); });
      }
      return new Promise<ExecResult>((resolve) => { opts?.signal?.addEventListener('abort', () => resolve({ stdout: '', exitCode: 1, aborted: true })); });
    };
    const cli = new AgentBrowserCli({ session: 's', exec, control, watchdog });
    const outcome = cli.run(['click', '@e1']).then(() => undefined, (e: unknown) => e);
    await vi.advanceTimersByTimeAsync(8_500); // the dismiss is out
    expect(signals).toHaveLength(1);
    expect(signals[0]!.aborted).toBe(false);
    control.shutDown('cancelled_by_close'); // close_session closes it now
    expect(signals[0]!.aborted).toBe(true);
    expect(await outcome).toBeInstanceOf(BrowserClosedError);
  });

  it('no dismiss is sent for a session that was closed, whatever timer is still pending: the command lines of a session share its control by its name', async () => {
    const { control, watchdog, calls } = dog();
    const exec: ExecFn = (_b, args, opts) => { calls.push({ args, opts }); return new Promise<ExecResult>(() => undefined); };
    registerSessionControl('s-closed', control);
    try {
      // A command line given only the session's name (an adapter's) finds the control that way; the control is shut while its stall timer is pending, and the shut-down is
      // what ends the command, so the timer's dismiss never goes out.
      const other = new AgentBrowserCli({ session: 's-closed', exec, watchdog });
      void other.run(['snapshot']).catch(() => undefined);
      await vi.advanceTimersByTimeAsync(1_000);
      control.shutDown('cancelled_by_close');
      await vi.advanceTimersByTimeAsync(20_000);
      expect(calls.filter((c) => c.args.includes('dialog'))).toEqual([]);
    } finally {
      releaseSessionControl('s-closed', control);
    }
  });
});

describe('a review batch is allowed what its commands need (the watchdog\'s API for the capture)', () => {
  it('adds each pause as long as it is, a screenshot, a page program, and the rest, to the watchdog\'s own stall time', () => {
    expect(batchAllowanceMs([['wait', '150'], ['screenshot', '/tmp/a.png'], ['eval', 'x']])).toBe(150 + 4_000 + 6_000);
    expect(batchAllowanceMs([['eval', 'x']])).toBe(6_000);
    expect(batchAllowanceMs([['wait', 'nonsense'], ['click', '@e1']])).toBe(1_000);
    expect(batchAllowanceMs([])).toBe(0);
  });

  const watched = (answerMs = 40_000) => {
    vi.useFakeTimers();
    const control = new SessionControl();
    const stuck: number[] = [];
    const seen: ExecOptions[] = [];
    const exec: ExecFn = (_b, _a, opts) => { if (opts) seen.push(opts); return new Promise<ExecResult>((resolve) => { opts?.signal?.addEventListener('abort', () => resolve({ stdout: '', exitCode: 1, aborted: true })); setTimeout(() => resolve({ stdout: '[]', exitCode: 0 }), answerMs); }); };
    const cli = new AgentBrowserCli({ session: 's', exec, control, allowEval: true, watchdog: { stallMs: 8_000, graceMs: 5_000, verbs: WATCHED_VERBS, onStuck: async (i) => { stuck.push(i.waitedMs); control.shutDown('native_dialog_unhandled'); } } });
    return { cli, stuck, seen };
  };
  const shot = (n: number): string => join(tmpdir(), 'hoike-review-abc123', `shot-${String(n)}.png`);
  const BATCH = [['eval', 'program'], ['wait', '150'], ['screenshot', shot(2)], ['wait', '150'], ['screenshot', shot(4)]];

  it('is not killed for taking longer than a quick command: 8 s, plus what its commands may take, is silence enough', async () => {
    const { cli, stuck, seen } = watched(20_000); // a heavy page: it answers at 20 s
    const done = cli.reviewBatch(BATCH).then(() => 'answered', (e: unknown) => e);
    await vi.advanceTimersByTimeAsync(14_000); // an ordinary command would have been closed at 13 s
    expect(stuck).toEqual([]);
    expect(seen[0]!.timeoutMs).toBeGreaterThan(30_000); // and its time limit is not the quick commands' 30 s
    await vi.advanceTimersByTimeAsync(7_000);
    expect(await done).toBe('answered');
    expect(stuck).toEqual([]);
  });

  it('is still ended when it really is stuck: after the allowance and the grace', async () => {
    const { cli, stuck } = watched();
    const done = cli.reviewBatch(BATCH).then(() => undefined, (e: unknown) => e);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(stuck).toHaveLength(1);
    expect(stuck[0]).toBeGreaterThanOrEqual(8_000 + batchAllowanceMs(BATCH) + 5_000);
    expect(await done).toBeInstanceOf(PageNotAnsweringError);
  });

  it('the capture can say its own number: a stall allowance and a time limit, and 0 leaves the batch unwatched', async () => {
    const a = watched();
    const first = a.cli.reviewBatch(BATCH, { stallMs: 20_000, timeoutMs: 90_000 }).then(() => undefined, () => undefined);
    await vi.advanceTimersByTimeAsync(22_000);
    expect(a.stuck).toEqual([]); // 20 s of silence, then 5 s of grace: not over at 22 s
    expect(a.seen[0]!.timeoutMs).toBe(90_000);
    await vi.advanceTimersByTimeAsync(40_000);
    await first;
    const b = watched();
    const second = b.cli.reviewBatch(BATCH, { stallMs: 0 }).then(() => 'answered', (e: unknown) => e);
    await vi.advanceTimersByTimeAsync(39_000);
    expect(b.stuck).toEqual([]);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(await second).toBe('answered');
  });
});

describe('an adapter\'s command line for a session whose browser was closed on purpose', () => {
  // A fake agent-browser that logs every command it is started for, answers every one at once, and never answers `snapshot` (as a daemon held by a dialog does).
  const fake = (): { bin: string; log: () => string[]; dir: string } => {
    const dir = mkdtempSync(join(tmpdir(), 'fakeab-'));
    const logFile = join(dir, 'log');
    const bin = join(dir, 'agent-browser');
    writeFileSync(bin, `#!/usr/bin/env node
const fs = require('node:fs');
const a = process.argv.slice(2);
const verb = a[a.indexOf('--session') + 2];
fs.appendFileSync(${JSON.stringify(logFile)}, verb + '\\n');
if (verb === 'snapshot') setTimeout(() => {}, 60000);
else console.log(JSON.stringify({ success: true, data: verb === 'get' ? { url: 'https://x.test/' } : {}, error: null }));
`);
    chmodSync(bin, 0o755);
    return { bin, dir, log: () => { try { return readFileSync(logFile, 'utf8').split('\n').filter((l) => l !== ''); } catch { return []; } } };
  };

  it('refuses to run once the watchdog has closed the browser and the session was closed: nothing starts a daemon and a Chrome with no guard (the test the review asked for)', async () => {
    const f = fake();
    const session = `b1-${String(process.pid)}`;
    const env = { ...process.env, AGENT_BROWSER_SOCKET_DIR: f.dir, HOME: f.dir }; // an empty socket directory: there is no daemon to find
    const driver = createAgentBrowserDriver(session, { binary: f.bin, env, watchdog: { stallMs: 150, graceMs: 3000 }, load: () => ({ load: 1, processors: 10 }) });
    // The adapter's own command lines, as fixtures.ts, member-joiner.ts, member-cleanup.ts and interactive-auth.ts build them: a session name, nothing else.
    const adapter = new AgentBrowserCli({ session, binary: f.bin, env });
    try {
      expect(await adapter.run(['get', 'url'])).toEqual({ url: 'https://x.test/' }); // before: they work as they always did
      expect(sessionControlFor(session)?.closed).toBeUndefined();
      // A step's command is held by a dialog the shim could not see; the watchdog closes the browser. The grace is long enough for the fake's `dialog dismiss` to start and answer on a busy computer (it answers at once).
      await expect(driver.snapshot()).rejects.toBeInstanceOf(NativeDialogUnhandledError);
      expect(driver.closedReason?.()).toMatchObject({ reason: 'native_dialog_unhandled' });
      // Then the session is closed, as close_session does, and its scope is torn down through the adapter's lines.
      await driver.close();
      const before = f.log().length;
      for (const argv of [['get', 'url'], ['open', 'https://x.test/'], ['eval', 'window.Auth']]) {
        await expect(adapter.run(argv), argv[0]).rejects.toBeInstanceOf(BrowserClosedError);
      }
      await expect(adapter.batch([['snapshot']])).rejects.toBeInstanceOf(BrowserClosedError);
      expect(f.log().length).toBe(before); // not one more process was started for the session
      // Nothing was run to close it either: with no daemon on file, closing it from outside starts nothing.
      expect(f.log()).not.toContain('close');
      expect(f.log().filter((v) => v === 'get').length).toBe(1);
    } finally {
      await driver.close().catch(() => undefined);
      rmSync(f.dir, { recursive: true, force: true });
    }
  }, 30_000);

  it('a session name that no driver registered runs as it always did', async () => {
    const f = fake();
    try {
      expect(await new AgentBrowserCli({ session: 'never-registered', binary: f.bin, env: { ...process.env, HOME: f.dir } }).run(['get', 'url'])).toEqual({ url: 'https://x.test/' });
    } finally {
      rmSync(f.dir, { recursive: true, force: true });
    }
  });
});
