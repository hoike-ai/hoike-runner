import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { readFile, readdir, rm } from 'node:fs/promises';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { chromeProfilesOf, isDeadState, listProcesses, looksLikeAgentBrowser, processRunning, socketDirOf, treeTopDown, type ProcessInfo } from './session-kill.js';

// No browser outlives the runner that started it. agent-browser's daemon and its Chrome each lead a process group of their own, so ending the runner, its terminal or its service ends neither. So:
//   - a runner keeps its sessions' files in a folder of its own, with a file that says whose it is. Everything it starts has that folder in its environment, which is how its browsers are known: never by
//     the name of a program, which is also the name of the person's own Chrome;
//   - it ends them when it stops, whichever way it is asked to (SIGTERM, SIGINT, SIGHUP; a second time at once). Node ends at a SIGHUP under `nohup` too, so hearing it takes
//     nothing away;
//   - a runner that starts ends what is left in the folder of one that is gone (it was killed, or the computer had no time for it);
//   - and a daemon that hears nothing for a while ends by itself, with its Chrome (`AGENT_BROWSER_IDLE_TIMEOUT_MS`, set for each job in `session/browser.ts`).

const FOLDER = /^hoike-[0-9a-f]{8}$/;
const OWNER = 'owner.json';
const VARIABLE = 'AGENT_BROWSER_SOCKET_DIR';
/** A Unix socket's whole path may be about 100 bytes: the folder, a session's name of up to 30, and `.sock`. */
const MAX_FOLDER = 66;

interface Owner { pid: number; started: string; host: string }

/** When a process started, as a number that no later process of the same id has, and that no time zone changes. Undefined: it is not there, or that can't be read. */
async function startOf(pid: number): Promise<string | undefined> {
  if (existsSync('/proc/self/stat')) {
    // The 22nd field, counted after the name, which may hold spaces.
    return readFile(`/proc/${String(pid)}/stat`, 'utf8').then((t) => t.slice(t.lastIndexOf(')') + 2).split(' ')[19], () => undefined);
  }
  return new Promise((done) => { execFile('ps', ['-o', 'lstart=', '-p', String(pid)], { env: { ...process.env, LC_ALL: 'C', TZ: 'UTC' } }, (err, out) => {
    const at = err ? Number.NaN : Date.parse(`${out.trim()} UTC`);
    done(Number.isNaN(at) ? undefined : String(at / 1000));
  }); });
}

/** The processes that were started with this folder in their environment. */
async function startedFrom(dir: string): Promise<Set<number>> {
  const found = new Set<number>();
  if (existsSync('/proc/self/environ')) {
    for (const name of await readdir('/proc').catch(() => [] as string[])) {
      if (!/^\d+$/.test(name)) continue;
      const env = await readFile(`/proc/${name}/environ`, 'utf8').catch(() => '');
      if (env.split('\u0000').includes(`${VARIABLE}=${dir}`)) found.add(Number(name));
    }
    return found;
  }
  const text = await new Promise<string>((done) => { execFile('ps', ['axeww', '-o', 'pid=,command='], { maxBuffer: 256 * 1024 * 1024 }, (err, out) => done(err ? '' : out)); });
  for (const line of text.split('\n')) if (`${line} `.includes(`${VARIABLE}=${dir} `)) found.add(Number.parseInt(line, 10));
  return found;
}

/** Of those, agent-browser's daemon and its Chrome: what else the runner starts has the same environment, and is left alone. */
const isBrowser = (p: ProcessInfo): boolean => looksLikeAgentBrowser(p) || p.command.includes('agent-browser-chrome-');

/** Ends every browser started from this folder, its daemon and its helpers, and removes the profiles it made. Answers how many processes that were, and how many still run. */
export async function endBrowsersOf(dir: string): Promise<{ ended: number; left: number }> {
  const ended = new Set<number>();
  const profiles = new Set<string>();
  let left: ProcessInfo[] = [];
  for (let round = 0; round < 6; round++) {
    if (round > 0) await new Promise((r) => setTimeout(r, 150));
    const [ours, all] = await Promise.all([startedFrom(dir), listProcesses()]);
    const roots = all.filter((p) => p.pid !== process.pid && ours.has(p.pid) && !isDeadState(p.state) && isBrowser(p));
    left = [...new Map(roots.flatMap((p) => treeTopDown(p.pid, all)).map((p) => [p.pid, p])).values()].filter((p) => !isDeadState(p.state));
    if (left.length === 0) break;
    for (const d of chromeProfilesOf(left)) profiles.add(d);
    // Stopped first, parents before children, so that none starts another in place of one that died. Then each group as a whole, and each process.
    const signal = (pid: number, s: NodeJS.Signals): void => { try { process.kill(pid, s); } catch { /* it is gone, or leads no group */ } };
    for (const p of left) signal(p.pid, 'SIGSTOP');
    for (const p of left) { ended.add(p.pid); signal(-p.pid, 'SIGKILL'); signal(p.pid, 'SIGKILL'); }
  }
  for (const d of profiles) await rm(d, { recursive: true, force: true }).catch(() => undefined);
  return { ended: ended.size, left: left.length };
}

/** Ends what runners that are gone left behind. A folder of another computer (a shared disk, another container) is not judged: whether its runner is there can't be known from here. */
export async function sweepBrowsers(base: string): Promise<number> {
  let ended = 0;
  for (const name of await readdir(base).catch(() => [] as string[])) {
    if (!FOLDER.test(name)) continue;
    const dir = join(base, name);
    let owner: Owner;
    try { owner = JSON.parse(readFileSync(join(dir, OWNER), 'utf8')) as Owner; } catch { continue; } // being made, or not a runner's
    if (owner.host !== hostname() || !Number.isInteger(owner.pid)) continue;
    if (await processRunning(owner.pid)) {
      const started = await startOf(owner.pid);
      if (started === undefined || started === owner.started || !/^\d+$/.test(owner.started)) continue; // it runs, or that can't be told
    }
    const done = await endBrowsersOf(dir);
    ended += done.ended;
    if (done.left === 0) rmSync(dir, { recursive: true, force: true });
  }
  return ended;
}

export interface OwnBrowsers {
  /** Ends every browser this runner started, and takes its folder away. The signals are the process's own again after it. */
  end(): Promise<void>;
}

const SIGNALS = { SIGHUP: 1, SIGINT: 2, SIGTERM: 15 } as const;

/**
 * Gives this process's browsers a folder of their own (`env` is changed: every later command of agent-browser's takes it from there), after ending what runners that are gone left. `stop` is called at
 * the first signal, for an orderly stop; at the second the browsers are ended at once, and the process with them. Never throws: a runner that can have no folder runs as it did without one.
 */
export async function ownBrowsers(o: { env: NodeJS.ProcessEnv; stop: () => void; log: (line: string) => void }): Promise<OwnBrowsers> {
  const base = socketDirOf(o.env);
  const before = o.env[VARIABLE];
  let dir: string | undefined = join(base, `hoike-${randomBytes(4).toString('hex')}`);
  try {
    const swept = await sweepBrowsers(base);
    if (swept > 0) o.log(`Ended a browser that a runner before this one left running (${String(swept)} process${swept === 1 ? '' : 'es'}).`);
  } catch { /* the next start tries again */ }
  try {
    const started = await startOf(process.pid);
    if (Buffer.byteLength(dir) > MAX_FOLDER || started === undefined) dir = undefined;
    else {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      writeFileSync(join(dir, OWNER), JSON.stringify({ pid: process.pid, started, host: hostname() } satisfies Owner), { mode: 0o600 });
      o.env[VARIABLE] = dir;
    }
  } catch { dir = undefined; }

  const mine = dir;
  /** The last chance, when there is no time to wait: each daemon is asked to end, and it takes its Chrome along. */
  const atExit = (): void => {
    if (mine === undefined) return;
    try {
      const pids = readdirSync(mine).filter((f) => f.endsWith('.pid')).map((f) => Number.parseInt(readFileSync(join(mine, f), 'utf8'), 10)).filter((pid) => pid > 1);
      for (const pid of pids) try { process.kill(-pid, 'SIGTERM'); } catch { /* it is gone */ }
      if (pids.length === 0) rmSync(mine, { recursive: true, force: true });
    } catch { /* the next start sweeps it */ }
  };
  let ending: Promise<void> | undefined;
  const end = (): Promise<void> => ending ??= (async () => {
    if (mine !== undefined) {
      const { left } = await endBrowsersOf(mine).catch(() => ({ left: 1 }));
      if (left === 0) rmSync(mine, { recursive: true, force: true });
      if (before === undefined) delete o.env[VARIABLE]; else o.env[VARIABLE] = before;
    }
    for (const [sig, h] of handlers) process.off(sig, h);
    process.off('exit', atExit);
  })();
  let asked = false;
  const handlers = (Object.keys(SIGNALS) as Array<keyof typeof SIGNALS>).map((sig) => [sig, (): void => {
    if (!asked) { asked = true; o.stop(); return; }
    void end().finally(() => process.exit(128 + SIGNALS[sig]));
  }] as const);
  for (const [sig, h] of handlers) process.on(sig, h);
  process.on('exit', atExit);
  return { end };
}
