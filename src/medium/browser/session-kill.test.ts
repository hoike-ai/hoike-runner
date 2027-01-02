import { mkdtempSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { ExecFn } from './cli.js';
import { chromeProfilesOf, closeAndKill, descendantsOf, isDeadState, looksLikeAgentBrowser, runningDaemon, socketDirOf, stateOfProcStat, treeTopDown, type ProcessInfo } from './session-kill.js';

// Closing a session from outside: `close` with a short limit, then a kill of the daemon's process tree, top-down, looked at again afterwards, and
// a clean-up of its files. Run here over a fake process table that behaves as processes do: a stopped process starts nothing, a killed one is gone, Chrome starts a
// replacement for a helper that dies while it still runs. No browser is started and no real process is signalled.

const dirs: string[] = [];
const socketDir = (): string => { const d = mkdtempSync(join(tmpdir(), 'sk-')); dirs.push(d); return d; };
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

const DAEMON = '/usr/lib/node_modules/agent-browser/bin/agent-browser-linux-x64';
const PROFILE = `${tmpdir()}/agent-browser-chrome-1b2c3d4e-0000-4000-8000-000000000001`;
const chrome = (extra: string): string => `/usr/bin/chromium ${extra} --user-data-dir=${PROFILE}`;
const baseTable = (): ProcessInfo[] => [
  { pid: 1, ppid: 0, command: '/sbin/init' },
  { pid: 500, ppid: 1, command: DAEMON },
  { pid: 501, ppid: 500, command: chrome('--remote-debugging-port=0 --headless=new') },
  { pid: 502, ppid: 501, command: chrome('--type=renderer') },
  { pid: 503, ppid: 501, command: chrome('--type=gpu-process') },
  { pid: 600, ppid: 1, command: `${DAEMON} --json --session other open x` }, // a client of another session: never touched
  { pid: 601, ppid: 1, command: '/usr/bin/chromium --remote-debugging-port=0 --user-data-dir=/tmp/agent-browser-chrome-ffff' }, // another session's Chrome
];

interface Sim {
  table: Map<number, { info: ProcessInfo; alive: boolean; stopped: boolean; zombie: boolean }>;
  events: string[];
  /** Pids a kill does not take down (an unkillable process, to prove the answer). */
  immune: Set<number>;
  kill(pid: number, sig: 'SIGSTOP' | 'SIGKILL'): void;
  list(): Promise<ProcessInfo[]>;
  alive(pid: number): boolean;
}
/**
 * `respawn`: Chrome starts a new helper when one dies while its parent is running (not stopped).
 * `zombies`: a killed process stays in the process table, state Z, because nobody collects it (node is process 1 on the pod): `kill -0` still finds it, and the listing shows it.
 * The listing reports `Z` the way /proc and `ps` do; `alive` is the old check, a signal 0, to prove the kill no longer relies on it.
 */
function sim(rows: ProcessInfo[], over: { respawn?: boolean; zombies?: boolean } = {}): Sim {
  const table: Sim['table'] = new Map(rows.map((r) => [r.pid, { info: r, alive: true, stopped: false, zombie: false }]));
  const events: string[] = [];
  const immune = new Set<number>();
  let next = 700;
  return {
    table, events, immune,
    kill(pid, sig) {
      const p = table.get(pid);
      if (p === undefined || !p.alive) return;
      events.push(`${sig === 'SIGSTOP' ? 'STOP' : 'KILL'} ${String(pid)}`);
      if (sig === 'SIGSTOP') { p.stopped = true; return; }
      if (immune.has(pid)) return;
      p.alive = false;
      p.zombie = over.zombies === true;
      const parent = table.get(p.info.ppid);
      if (over.respawn === true && parent?.alive === true && !parent.stopped && /--type=/.test(p.info.command)) {
        const pid2 = next++;
        table.set(pid2, { info: { pid: pid2, ppid: p.info.ppid, command: p.info.command }, alive: true, stopped: false, zombie: false });
        events.push(`SPAWN ${String(pid2)}`);
      }
    },
    list: async () => [...table.values()].filter((p) => p.alive || p.zombie).map((p) => (p.zombie ? { ...p.info, state: 'Z' } : { ...p.info, state: p.stopped ? 'T' : 'S' })),
    alive: (pid) => { const p = table.get(pid); return p !== undefined && (p.alive || p.zombie); },
  };
}

const execAnswer = (answer: 'ok' | 'hangs' | 'fails'): { fn: ExecFn; calls: string[][] } => {
  const calls: string[][] = [];
  const fn: ExecFn = async (_bin, args) => {
    calls.push(args);
    if (answer === 'hangs') return { stdout: '', exitCode: 1, timedOut: true };
    if (answer === 'fails') return { stdout: '', exitCode: 1 };
    return { stdout: '{"success":true,"data":{"closed":true},"error":null}', exitCode: 0 };
  };
  return { fn, calls };
};

describe('runningDaemon', () => {
  const trouble = (code: string): Error => Object.assign(new Error(code), { code });
  const asked = (answers: Array<string | Error>): { now: Promise<number | undefined>; left: Array<string | Error> } => {
    const left = [...answers];
    return { left, now: runningDaemon('s1', {}, async () => { const a = left.shift()!; if (a instanceof Error) throw a; return a; }) };
  };
  const me = `${String(process.pid)}\n`;

  it('is the process on file, or none when there is no file or no such process', async () => {
    expect(await asked([me]).now).toBe(process.pid);
    expect(await asked([trouble('ENOENT')]).now).toBeUndefined();
    expect(await asked(['2147483646']).now).toBeUndefined();
  });
  it('reads the file again when it could not be read, or says nothing yet', async () => {
    const a = asked([trouble('EMFILE'), '', me]);
    expect(await a.now).toBe(process.pid);
    expect(a.left).toEqual([]);
  });
  it('never takes a file it can\'t read for a daemon that is gone', async () => {
    await expect(asked(Array.from({ length: 9 }, () => trouble('EMFILE'))).now).rejects.toThrow('EMFILE');
  });
});

describe('the process tree', () => {
  it('lists a process and everything under it, children before parents (descendantsOf) or parents first (treeTopDown), and nothing else', () => {
    expect(descendantsOf(500, baseTable()).map((p) => p.pid)).toEqual([502, 503, 501, 500]);
    expect(treeTopDown(500, baseTable()).map((p) => p.pid)).toEqual([500, 501, 502, 503]);
    expect(descendantsOf(999, baseTable())).toEqual([]);
    expect(treeTopDown(999, baseTable())).toEqual([]);
  });

  it('finds the profile directories agent-browser made for Chrome under these processes, and no other directory', () => {
    expect(chromeProfilesOf(treeTopDown(500, baseTable()))).toEqual([PROFILE]);
    expect(chromeProfilesOf([{ pid: 1, ppid: 0, command: 'chrome --user-data-dir=/home/me/.config/chrome' }])).toEqual([]);
    expect(chromeProfilesOf([{ pid: 1, ppid: 0, command: 'chrome --user-data-dir=/etc/agent-browser-chrome-x' }])).toEqual([]); // not under a temp directory
  });

  it('recognises the agent-browser DAEMON, and never a Chrome process of any session, a client, or anything else that has the name in its command line', () => {
    expect(looksLikeAgentBrowser(baseTable()[1])).toBe(true);
    for (const p of [baseTable()[0], baseTable()[2], baseTable()[3], baseTable()[5], baseTable()[6], undefined]) expect(looksLikeAgentBrowser(p), p?.command).toBe(false);
    // Crashpad's handler names the profile in its --database, and Chrome's helpers carry --type: neither is a daemon, though the path says agent-browser.
    expect(looksLikeAgentBrowser({ pid: 9, ppid: 501, command: `/usr/bin/chrome_crashpad_handler --database=${PROFILE}/Crashpad` })).toBe(false);
    expect(looksLikeAgentBrowser({ pid: 9, ppid: 1, command: '/usr/bin/postgres -D /var/lib/postgresql' })).toBe(false);
  });

  it('reads a process\'s state from /proc/<pid>/stat after the LAST parenthesis, and calls a zombie or a dead one gone', () => {
    expect(stateOfProcStat('1234 (agent-browser) S 1 1234 1234 0 -1 4194560')).toBe('S');
    expect(stateOfProcStat('1234 (node) Z 1 1234 1234 0 -1 4194560')).toBe('Z');
    expect(stateOfProcStat('77 (a (b) c) T 1 77 77 0 -1 0')).toBe('T'); // a name with parentheses and spaces
    expect(stateOfProcStat('nonsense')).toBeUndefined();
    for (const [state, dead] of [['Z', true], ['Z+', true], ['X', true], ['S', false], ['R', false], ['T', false], ['Ss', false], [undefined, false]] as const) expect(isDeadState(state), String(state)).toBe(dead);
  });

  it('knows where the daemon keeps its files: its own variable, else the runtime directory, else the home directory', () => {
    expect(socketDirOf({ AGENT_BROWSER_SOCKET_DIR: '/run/ab', XDG_RUNTIME_DIR: '/run/user/1', HOME: '/root' })).toBe('/run/ab');
    expect(socketDirOf({ XDG_RUNTIME_DIR: '/run/user/1', HOME: '/root' })).toBe('/run/user/1/agent-browser');
    expect(socketDirOf({ HOME: '/root' })).toBe('/root/.agent-browser');
  });
});

describe('closeAndKill', () => {
  const run = async (o: { answer: 'ok' | 'hangs' | 'fails'; withPid?: boolean; pidOf?: number; sim?: Sim; daemonSession?: string | undefined; closeLeaves?: boolean; atOnce?: boolean }) => {
    const dir = socketDir();
    const world = o.sim ?? sim(baseTable());
    if (o.withPid !== false) writeFileSync(join(dir, 's1.pid'), String(o.pidOf ?? 500));
    for (const ext of ['sock', 'engine', 'stream', 'version']) writeFileSync(join(dir, `s1.${ext}`), '');
    writeFileSync(join(dir, 'other.pid'), '600'); // another session's files stay
    const removed: string[] = [];
    const e = execAnswer(o.answer);
    // `close` that answers and takes the daemon with it, as a healthy one does.
    const exec: ExecFn = async (b, a, x) => { const r = await e.fn(b, a, x); if (r.exitCode === 0 && o.closeLeaves === true) for (const p of world.table.values()) p.alive = false; return r; };
    const result = await closeAndKill({
      session: 's1', binary: 'agent-browser', env: { AGENT_BROWSER_SOCKET_DIR: dir }, closeTimeoutMs: 50, settleMs: 30,
      exec, listProcesses: world.list, kill: world.kill, alive: world.alive, removeDir: async (p) => { removed.push(p); },
      daemonSession: async () => o.daemonSession, sleep: async () => undefined, ...(o.atOnce === true ? { atOnce: true } : {}),
    });
    return { result, world, removed, calls: e.calls, dir };
  };

  it('a daemon that answers close and leaves is closed, and nothing is killed', async () => {
    const r = await run({ answer: 'ok', closeLeaves: true });
    expect(r.result).toEqual({ how: 'closed', killed: [] });
    expect(r.world.events).toEqual([]);
    expect(r.calls).toEqual([['--json', '--session', 's1', 'close']]);
  });

  it('a daemon that answers close but stays (a dialog holds the page: measured on 0.27.0) is killed anyway, parents first, with its files and its profile', async () => {
    const r = await run({ answer: 'ok' });
    expect(r.result).toMatchObject({ how: 'killed', killed: [500, 501, 502, 503] });
    // Everything is stopped before anything is killed, and the daemon and Chrome go before their helpers: no parent is alive to start a replacement.
    expect(r.world.events).toEqual(['STOP 500', 'STOP 500', 'STOP 501', 'STOP 502', 'STOP 503', 'KILL 500', 'KILL 501', 'KILL 502', 'KILL 503']);
    expect(r.removed).toEqual([PROFILE]);
    expect(existsSync(join(r.dir, 's1.pid'))).toBe(false);
    expect(existsSync(join(r.dir, 's1.sock'))).toBe(false);
    expect(existsSync(join(r.dir, 'other.pid'))).toBe(true); // another session's files are never touched
    expect(r.world.table.get(600)!.alive && r.world.table.get(601)!.alive).toBe(true); // nor its processes
  });

  it('at once: the daemon is stopped before anything is looked at, and never asked to close (a command that waits in it could start another Chrome)', async () => {
    const world = sim(baseTable());
    const r = await run({ answer: 'ok', sim: world, atOnce: true });
    expect(r.result).toMatchObject({ how: 'killed', killed: [500, 501, 502, 503] });
    expect(world.events[0]).toBe('STOP 500');
    expect(r.calls).toEqual([]);
  });

  it('Chrome does not get to replace a helper that dies: nothing is left running, and it says so only after looking again', async () => {
    // A bottom-up kill of this table leaves a new GPU process behind; a top-down one does not.
    const world = sim(baseTable(), { respawn: true });
    const r = await run({ answer: 'hangs', sim: world });
    expect(r.result.how).toBe('killed');
    expect(world.events.some((e) => e.startsWith('SPAWN'))).toBe(false);
    expect([...world.table.values()].filter((p) => p.alive && p.info.pid >= 500 && p.info.pid < 600).map((p) => p.info.pid)).toEqual([]);
  });

  it('a process of the session that was started before it was stopped, or that was re-parented away from the tree, is found by its profile directory and killed too', async () => {
    const world = sim([...baseTable(), { pid: 800, ppid: 1, command: `/usr/bin/chrome_crashpad_handler --monitor-self-annotation=ptype=crashpad-handler --database=${PROFILE}/Crashpad --user-data-dir=${PROFILE}` }]);
    const r = await run({ answer: 'hangs', sim: world });
    expect(r.result.how).toBe('killed');
    expect(world.table.get(800)!.alive).toBe(false);
    expect(r.result.killed).toContain(800);
    expect(world.table.get(601)!.alive).toBe(true); // another session's Chrome has another profile
  });

  it('answers not_killed, naming what is left, when something of the browser cannot be killed (the old code said killed without looking)', async () => {
    const world = sim(baseTable());
    world.immune.add(503);
    const r = await run({ answer: 'hangs', sim: world });
    expect(r.result).toMatchObject({ how: 'not_killed', survivors: [503] });
    expect(r.result.detail).toContain('1 process');
    expect(existsSync(join(r.dir, 's1.pid'))).toBe(true); // the session's files are kept while its browser may still be running
    expect(r.removed).toEqual([]);
  });

  it('a killed process that nobody collects is a zombie, not a survivor: the kill says killed, looks no further, and the files go', async () => {
    // On the pod node is process 1 and collects only what it started, so every daemon and Chrome that is killed stays in the table as Z, and `kill -0` still finds it.
    const world = sim(baseTable(), { zombies: true });
    const r = await run({ answer: 'ok', sim: world });
    expect(r.result).toMatchObject({ how: 'killed', killed: [500, 501, 502, 503] });
    expect(r.result.survivors).toBeUndefined();
    expect([500, 501, 502, 503].every((id) => world.alive(id))).toBe(true); // the old check would have called each of them running
    expect(r.removed).toEqual([PROFILE]);
    expect(existsSync(join(r.dir, 's1.pid'))).toBe(false);
  });

  it('a real survivor next to zombies is still reported, and only it', async () => {
    const world = sim(baseTable(), { zombies: true });
    world.immune.add(503);
    const r = await run({ answer: 'hangs', sim: world });
    expect(r.result).toMatchObject({ how: 'not_killed', survivors: [503] });
  });

  it('a daemon that is already a zombie is gone: no `close` (it would start a daemon), and its stale files are cleared', async () => {
    const world = sim(baseTable(), { zombies: true });
    world.kill(500, 'SIGKILL'); // killed on an earlier try, and still in the table
    const r = await run({ answer: 'ok', sim: world });
    expect(r.result.how).toBe('gone');
    expect(r.calls).toEqual([]);
    expect(existsSync(join(r.dir, 's1.pid'))).toBe(false);
  });

  it('runs NO command when there is no daemon: no process id on file, or a process that is not there (close would start one)', async () => {
    const none = await run({ answer: 'ok', withPid: false });
    expect(none.result).toEqual({ how: 'gone', killed: [] });
    expect(none.calls).toEqual([]);
    expect(none.world.events).toEqual([]);
    const stale = await run({ answer: 'ok', pidOf: 4242 }); // a pid file for a process that no longer exists
    expect(stale.result).toEqual({ how: 'gone', killed: [] });
    expect(stale.calls).toEqual([]);
    expect(existsSync(join(stale.dir, 's1.pid'))).toBe(false); // its stale files are cleared, so the next command starts clean
    const sock = join(stale.dir, 's1.sock');
    expect(existsSync(sock)).toBe(false);
  });

  it('never touches a process that is not this session\'s daemon, even when the pid file names it: Chrome of another session, a helper, a recycled id', async () => {
    for (const [pid, why] of [[601, 'another session\'s Chrome'], [502, 'a Chrome helper'], [600, 'a client of another session'], [1, 'init']] as const) {
      const r = await run({ answer: 'hangs', pidOf: pid });
      expect(r.result.how, why).toBe(pid === 1 ? 'gone' : 'not_killed');
      expect(r.world.events, why).toEqual([]);
      expect(r.calls, why).toEqual([]); // not even a close
    }
    // A daemon that says it belongs to another session is left alone too.
    const other = await run({ answer: 'hangs', daemonSession: 's2' });
    expect(other.result).toMatchObject({ how: 'not_killed', detail: expect.stringContaining("session 's2'") });
    expect(other.world.events).toEqual([]);
    // One that says it is this session's is killed.
    expect((await run({ answer: 'hangs', daemonSession: 's1' })).result.how).toBe('killed');
  });

  it('runs `close` without the variables that load other browsers or scripts (the same scrub as every command)', async () => {
    const seen: Array<NodeJS.ProcessEnv | undefined> = [];
    const dir = socketDir();
    writeFileSync(join(dir, 's1.pid'), '500');
    const world = sim(baseTable());
    await closeAndKill({
      session: 's1', binary: 'agent-browser', env: { AGENT_BROWSER_SOCKET_DIR: dir, AGENT_BROWSER_CDP: 'ws://evil', AGENT_BROWSER_INIT_SCRIPTS: '/x.js', PATH: '/bin' },
      exec: async (_b, _a, o) => { seen.push(o?.env); return { stdout: '', exitCode: 1 }; }, listProcesses: world.list, kill: world.kill, alive: world.alive, closeTimeoutMs: 10, settleMs: 10,
      daemonSession: async () => undefined, sleep: async () => undefined, removeDir: async () => undefined,
    });
    expect(seen[0]).toMatchObject({ PATH: '/bin', AGENT_BROWSER_SOCKET_DIR: dir });
    expect(seen[0]!['AGENT_BROWSER_CDP']).toBeUndefined();
    expect(seen[0]!['AGENT_BROWSER_INIT_SCRIPTS']).toBeUndefined();
  });
});
