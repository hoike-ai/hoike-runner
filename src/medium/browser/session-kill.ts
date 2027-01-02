import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readdir, readFile, rm } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { defaultExec, scrubbedEnv, type ExecFn } from './cli.js';

// Closing one agent-browser session from outside. `agent-browser close` is a command like any other: the daemon serves one
// command at a time, so while it is inside a call that a native dialog holds, a `close` waits behind it (measured on 0.27.0: after a `click` on a
// `confirm()`, `close` answered nothing for 20 s). So the close is tried first, with a short limit, and when it does not answer the daemon and
// everything under it (Chrome and its helpers) are killed by process id, and the session's files are removed so the next command starts clean.
// Nothing here runs a command for the session after the kill: `close` on a session that has no daemon starts one.

/** A process, as the listing below reports it. */
export interface ProcessInfo {
  pid: number;
  ppid: number;
  command: string;
  /**
   * The process state letter, when the listing can say: `R`, `S`, `T` (stopped) and so on, `Z` for a zombie (killed, and its parent has not collected it) and `X` for dead.
   * /proc/<pid>/stat on Linux; `ps -o stat=` elsewhere (a letter followed by flags, `Z+`).
   */
  state?: string;
}

/** A process that no longer runs anything but is still in the process table: a zombie (`Z`), or one that is being removed (`X`). */
export function isDeadState(state: string | undefined): boolean {
  return state !== undefined && /^[ZX]/.test(state);
}

/** The state letter in the text of /proc/<pid>/stat: the character after the LAST `)` (the name in the parentheses may hold spaces and parentheses itself). */
export function stateOfProcStat(text: string): string | undefined {
  const close = text.lastIndexOf(')');
  if (close < 0) return undefined;
  const m = /^ (\S)/.exec(text.slice(close + 1));
  return m?.[1];
}

/**
 * Whether a process is still RUNNING (or stopped or asleep), not just present in the process table. `kill(pid, 0)` answers yes for a zombie too: a process that was killed and
 * whose parent has not collected it stays in the table until it is. On the pod node is process 1 and does not collect processes it did not start, so every daemon and Chrome
 * that Hoʻike kills stays a zombie for good, and the kill must not take that for "still running". Linux reads the state from /proc, elsewhere from `ps`.
 */
export async function processRunning(pid: number): Promise<boolean> {
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  return !isDeadState(await processState(pid));
}

/** The state of one process (see `ProcessInfo.state`), or undefined when it cannot be read (the process is gone, or there is nothing to read it with). */
export async function processState(pid: number): Promise<string | undefined> {
  if (existsSync('/proc/self/stat')) return readFile(`/proc/${String(pid)}/stat`, 'utf8').then(stateOfProcStat, () => undefined);
  return new Promise((done) => {
    execFile('ps', ['-o', 'stat=', '-p', String(pid)], { maxBuffer: 64 * 1024 }, (err, stdout) => {
      const text = stdout.trim();
      done(err || text === '' ? undefined : text);
    });
  });
}

/**
 * The process id of the session's daemon, or undefined when none runs: there is no file, or no such process. Any other trouble with the file (too many open files, one that is just being
 * written) says nothing of the daemon, so it is read again, and then this rejects: a healthy browser is not to be ended for it. Asked before every command, so it starts no process: a zombie
 * is looked for only where /proc can tell (on the pod nobody collects a daemon that died; elsewhere the system does).
 */
export async function runningDaemon(session: string, env: NodeJS.ProcessEnv, read: (path: string) => Promise<string> = (path) => readFile(path, 'utf8')): Promise<number | undefined> {
  const path = join(socketDirOf(scrubbedEnv(env)), `${session}.pid`);
  for (let tries = 1; ; tries++) {
    try {
      const pid = Number.parseInt((await read(path)).trim(), 10);
      if (!Number.isFinite(pid) || pid <= 1) throw new Error('it holds no process id');
      if (existsSync('/proc/self/stat')) return (await processRunning(pid)) ? pid : undefined;
      try { process.kill(pid, 0); return pid; } catch (err) { return (err as NodeJS.ErrnoException).code === 'EPERM' ? pid : undefined; }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      if (tries === DAEMON_READS) throw new Error(`the process id of agent-browser could not be read: ${(err as Error).message}`);
      await new Promise((r) => { setTimeout(r, 20 * tries); });
    }
  }
}
const DAEMON_READS = 4;

export interface CloseAndKillOptions {
  session: string;
  binary: string;
  env: NodeJS.ProcessEnv;
  /** How long `close` may take before the daemon is killed. Default 5 s. */
  closeTimeoutMs?: number;
  /** Kills the daemon and its Chrome without asking the daemon to close: a command that waits in it could start another Chrome first. */
  atOnce?: boolean;
  // Seams for tests.
  exec?: ExecFn;
  listProcesses?: () => Promise<ProcessInfo[]>;
  /** Signals one process: `SIGSTOP` (so it cannot start another) and `SIGKILL`. Default: `process.kill`. */
  kill?: (pid: number, signal: 'SIGSTOP' | 'SIGKILL') => void;
  /** Whether a process still RUNS: a zombie does not (`processRunning`: signal 0, then its state). */
  alive?: (pid: number) => boolean | Promise<boolean>;
  /** How long to wait, after `close` answered, for the daemon to be gone before it is killed anyway. Default 2 s. */
  settleMs?: number;
  /** The session a daemon process was started for (its `AGENT_BROWSER_SESSION`), or undefined when it cannot be read. Default: /proc on Linux, `ps eww` elsewhere. */
  daemonSession?: (pid: number) => Promise<string | undefined>;
  /** Where the daemon keeps its files. Default: what agent-browser itself uses (see `socketDirOf`). */
  socketDir?: string;
  removeDir?: (path: string) => Promise<void>;
  /** Waits (a test's fake time). Default: setTimeout. */
  sleep?: (ms: number) => Promise<void>;
}

export interface CloseAndKillResult {
  /**
   * `closed`: the daemon answered `close` and left. `killed`: it did not, and its process tree was killed (and looked at again: nothing of it was still running; a killed process that
   * its parent has not collected yet, a zombie, is gone for this purpose).
   * `gone`: there was no daemon to close (no process id on file, or its process was not there): no command was run. `not_killed`: something of it is still
   * running (`survivors`), or its process could not be identified as this session's daemon, so it was not touched.
   */
  how: 'closed' | 'killed' | 'gone' | 'not_killed';
  /** The process ids that were killed. */
  killed: number[];
  /** `not_killed` after a kill: the processes that were still running at the end. */
  survivors?: number[];
  detail?: string;
}

/** Where agent-browser keeps a session's `.pid` and `.sock` files: AGENT_BROWSER_SOCKET_DIR, else `$XDG_RUNTIME_DIR/agent-browser`, else `~/.agent-browser`. */
export function socketDirOf(env: NodeJS.ProcessEnv): string {
  const explicit = env['AGENT_BROWSER_SOCKET_DIR'];
  if (explicit !== undefined && explicit !== '') return explicit;
  const xdg = env['XDG_RUNTIME_DIR'];
  if (xdg !== undefined && xdg !== '') return join(xdg, 'agent-browser');
  return join(env['HOME'] ?? homedir(), '.agent-browser');
}

/** The files a daemon keeps for one session. Its `.lock` stays: agent-browser says it must never be removed while anything may wait for it. */
const SIDECARS = ['pid', 'sock', 'engine', 'stream', 'version', 'config', 'provider', 'extensions', 'exempt', 'target', 'attach', 'settings'] as const;

/** Every process on the machine with its parent and command line. /proc on Linux (the pod image has no `ps`), `ps` elsewhere. */
export async function listProcesses(): Promise<ProcessInfo[]> {
  if (existsSync('/proc/self/stat')) {
    const out: ProcessInfo[] = [];
    for (const name of await readdir('/proc').catch(() => [] as string[])) {
      if (!/^\d+$/.test(name)) continue;
      try {
        const stat = await readFile(`/proc/${name}/stat`, 'utf8');
        const m = /^(\d+) \((.*)\) (\S) (\d+) /s.exec(stat);
        if (!m) continue;
        const cmdline = (await readFile(`/proc/${name}/cmdline`, 'utf8').catch(() => '')).split('\u0000').join(' ').trim();
        out.push({ pid: Number(m[1]), ppid: Number(m[4]), command: cmdline !== '' ? cmdline : m[2]!, state: m[3]! });
      } catch {
        /* the process went away while it was read */
      }
    }
    return out;
  }
  return new Promise((done) => {
    execFile('ps', ['-A', '-o', 'pid=,ppid=,stat=,command='], { maxBuffer: 32 * 1024 * 1024 }, (err, stdout) => {
      if (err) { done([]); return; }
      const out: ProcessInfo[] = [];
      for (const line of stdout.split('\n')) {
        const m = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(.*)$/.exec(line);
        if (m) out.push({ pid: Number(m[1]), ppid: Number(m[2]), command: m[4]!, state: m[3]! });
      }
      done(out);
    });
  });
}

/** `root` and every process below it, children before parents. */
export function descendantsOf(root: number, all: readonly ProcessInfo[]): ProcessInfo[] {
  const byParent = new Map<number, ProcessInfo[]>();
  for (const p of all) byParent.set(p.ppid, [...(byParent.get(p.ppid) ?? []), p]);
  const order: ProcessInfo[] = [];
  const seen = new Set<number>([root]);
  const walk = (pid: number): void => {
    for (const child of byParent.get(pid) ?? []) {
      if (seen.has(child.pid)) continue;
      seen.add(child.pid);
      walk(child.pid);
      order.push(child);
    }
  };
  walk(root);
  const self = all.find((p) => p.pid === root);
  if (self) order.push(self);
  return order;
}

/** The profile directories agent-browser made for Chrome under these processes (`--user-data-dir=<tmp>/agent-browser-chrome-<id>`), and only those. */
export function chromeProfilesOf(procs: readonly ProcessInfo[]): string[] {
  const dirs = new Set<string>();
  for (const p of procs) {
    const m = /--user-data-dir=(\S+)/.exec(p.command);
    const dir = m?.[1];
    if (dir === undefined) continue;
    if (basename(dir).startsWith('agent-browser-chrome-') && (resolve(dir).startsWith(resolve(tmpdir())) || resolve(dir).startsWith('/tmp/') || resolve(dir).startsWith('/var/folders/'))) dirs.add(dir);
  }
  return [...dirs];
}


/**
 * True for the agent-browser DAEMON, and for nothing else that has agent-browser in its command line. Every Chrome process the daemon starts carries the profile directory
 * `agent-browser-chrome-<id>` (`--user-data-dir`, or the crashpad handler's `--database`) and Chrome's own `--type=` flags, and a client process carries `--session`: none of
 * those is the daemon, so a stale process id that was reused by one of them is never killed as if it were.
 */
export function looksLikeAgentBrowser(p: ProcessInfo | undefined): boolean {
  if (p === undefined) return false;
  const c = p.command;
  if (/agent-browser-chrome-|--user-data-dir|--type=|--remote-debugging|\s--json\s|\s--session\s/.test(c)) return false;
  return /agent-browser/i.test(c);
}

/** `AGENT_BROWSER_SESSION` of a running daemon, from its environment (/proc on Linux, `ps eww` on macOS), or undefined when it cannot be read. */
export async function daemonSessionOf(pid: number): Promise<string | undefined> {
  const fromText = (text: string): string | undefined => /(?:^|[\s\u0000])AGENT_BROWSER_SESSION=([^\s\u0000]+)/.exec(text)?.[1];
  if (existsSync('/proc/self/environ')) {
    try {
      return fromText(await readFile(`/proc/${String(pid)}/environ`, 'utf8'));
    } catch {
      return undefined;
    }
  }
  return new Promise((done) => {
    execFile('ps', ['eww', '-p', String(pid)], { maxBuffer: 4 * 1024 * 1024 }, (err, stdout) => done(err ? undefined : fromText(stdout)));
  });
}

/** `root` and everything under it, PARENTS FIRST (a breadth-first walk): the order to stop and kill them in, so no parent is alive to start a replacement for a child that died. */
export function treeTopDown(root: number, all: readonly ProcessInfo[]): ProcessInfo[] {
  const byParent = new Map<number, ProcessInfo[]>();
  for (const p of all) byParent.set(p.ppid, [...(byParent.get(p.ppid) ?? []), p]);
  const self = all.find((p) => p.pid === root);
  const out: ProcessInfo[] = self ? [self] : [];
  const seen = new Set<number>([root]);
  for (let i = 0; i < out.length; i++) {
    for (const child of byParent.get(out[i]!.pid) ?? []) {
      if (seen.has(child.pid)) continue;
      seen.add(child.pid);
      out.push(child);
    }
  }
  return out;
}

/**
 * Closes the session's browser: `close` with a short limit, then, if the daemon did not answer, a kill of its process tree. Never throws: what happened is in the result.
 * Does NOT touch the session through any other command afterwards, and runs no command at all when there is no daemon: `close` for a session that has none starts one.
 *
 * The kill goes top-down: every process of the tree is stopped (SIGSTOP) and then killed, parents first, so Chrome cannot start a new GPU or renderer process for one that
 * died. Then the machine is looked at again: any process that is still running from the tree, or that still names this session's profile directory, is stopped and killed
 * too, until nothing is left or the rounds run out, in which case the answer is `not_killed` with the survivors.
 */
export async function closeAndKill(opts: CloseAndKillOptions): Promise<CloseAndKillResult> {
  const exec = opts.exec ?? defaultExec;
  const env = scrubbedEnv(opts.env);
  const dir = opts.socketDir ?? socketDirOf(env);
  const closeMs = opts.closeTimeoutMs ?? 5_000;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const alive = opts.alive ?? processRunning;
  const signal = opts.kill ?? ((pid: number, sig: 'SIGSTOP' | 'SIGKILL') => { try { process.kill(pid, sig); } catch { /* already gone */ } });
  const list = opts.listProcesses ?? listProcesses;
  /** Of these, the ones that still run. The listing's own state is believed first (a zombie is in the table, and `kill -0` says it exists), then the seam. */
  const running = async (procs: readonly ProcessInfo[]): Promise<ProcessInfo[]> => {
    const out: ProcessInfo[] = [];
    for (const p of procs) if (!isDeadState(p.state) && (await alive(p.pid))) out.push(p);
    return out;
  };
  const pidFile = join(dir, `${opts.session}.pid`);
  const pid = await readFile(pidFile, 'utf8').then((t) => Number.parseInt(t.trim(), 10)).catch(() => Number.NaN);
  // No process id on file, or no such process (or one that was killed and is waiting to be collected): there is nothing to close, and a command would start something.
  if (!Number.isFinite(pid) || pid <= 1 || !(await alive(pid))) {
    await removeSidecars(dir, opts.session);
    return { how: 'gone', killed: [] };
  }
  const first = await list();
  const daemon = first.find((p) => p.pid === pid);
  if (daemon === undefined || isDeadState(daemon.state)) {
    await removeSidecars(dir, opts.session);
    return { how: 'gone', killed: [], detail: 'the daemon had already exited' };
  }
  if (!looksLikeAgentBrowser(daemon)) return { how: 'not_killed', killed: [], detail: `process ${String(pid)} is not an agent-browser daemon, so nothing was touched` };
  const named = await (opts.daemonSession ?? daemonSessionOf)(pid).catch(() => undefined);
  if (named !== undefined && named !== opts.session) return { how: 'not_killed', killed: [], detail: `process ${String(pid)} is the daemon of session '${named}', not '${opts.session}', so nothing was touched` };

  // The command that closes it, as a separate process. A daemon that is not stuck answers in well under a second.
  let answered = false;
  if (opts.atOnce !== true) try {
    const r = await exec(opts.binary, ['--json', '--session', opts.session, 'close'], { timeoutMs: closeMs, env });
    answered = r.exitCode === 0 && r.timedOut !== true && r.aborted !== true;
  } catch {
    answered = false;
  }
  // `close` answering is not the daemon leaving: while a dialog holds the page it answers `closed` with a warning and stays (measured on 0.27.0). So the process is looked at,
  // and it is killed unless it goes by itself within a moment.
  if (answered) {
    const until = Date.now() + (opts.settleMs ?? 2_000);
    while ((await alive(pid)) && Date.now() < until) await sleep(100);
    if (!(await alive(pid))) return { how: 'closed', killed: [] };
  }

  signal(pid, 'SIGSTOP'); // before the look: what it would start after it is not in the list
  const tree = treeTopDown(pid, await list());
  const profiles = chromeProfilesOf(tree);
  const killed = new Set<number>();
  const hit = (procs: readonly ProcessInfo[]): void => {
    for (const p of procs) signal(p.pid, 'SIGSTOP'); // nothing of the tree runs, so nothing starts a replacement
    for (const p of procs) {
      killed.add(p.pid);
      signal(p.pid, 'SIGKILL');
    }
  };
  hit(tree);
  let survivors: ProcessInfo[] = [];
  for (let round = 0; round < 5; round++) {
    await sleep(150);
    const now = await list();
    // What is left of the tree, and anything else that still names this session's profile (a helper Chrome re-parented to init, a replacement that was started before it was stopped).
    // A killed process that nobody has collected yet (a zombie) is not left: it runs nothing and a signal cannot reach it.
    const left = await running(now.filter((p) => killed.has(p.pid) || profiles.some((d) => p.command.includes(d))));
    const withKids = new Map<number, ProcessInfo>();
    for (const p of left) for (const q of treeTopDown(p.pid, now)) withKids.set(q.pid, q);
    survivors = await running([...withKids.values()]);
    if (survivors.length === 0) break;
    hit(survivors);
  }
  await sleep(50);
  const ids = (await running(survivors)).map((p) => p.pid);
  if (ids.length > 0) return { how: 'not_killed', killed: [...killed], survivors: ids, detail: `after the kill, ${String(ids.length)} process(es) of the session's browser were still running` };
  await removeSidecars(dir, opts.session);
  const removeDir = opts.removeDir ?? ((path: string) => rm(path, { recursive: true, force: true }));
  for (const d of profiles) await removeDir(d).catch(() => undefined);
  return { how: 'killed', killed: [...killed] };
}

async function removeSidecars(dir: string, session: string): Promise<void> {
  for (const ext of SIDECARS) await rm(join(dir, `${session}.${ext}`), { force: true }).catch(() => undefined);
}
