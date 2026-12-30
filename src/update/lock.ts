import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { linkSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { uptime } from 'node:os';
import { join } from 'node:path';
import { ownFolder } from '../setup/files.js';

// One process at a time changes this computer's runner: its installed copy (an update, by itself or by `hoike-runner update`, or setup's install), its config (runner.json) or its
// services (moving to one runner). The lock is a file made only if it isn't there, holding who made it (process id and a token of its own), when, and in which boot of the computer.
//
// A lock is taken over when the process that made it has ended, however long it has been held: a slow install is still going. A lock made before the computer last started is
// taken over too, whatever its process id: after a restart that id may well belong to another process now, even to the one asking. Taking one over is done holding a second
// file, made the same way, so that of two processes that both find the holder ended only one takes it over; the other finds the new holder going, and is refused.
// A file found left over (half written by a crash, or a takeover file whose maker ended) is moved aside before it is removed, and removed only if it is still the one found: one
// made meanwhile by another process is put back.
// The process that holds it may take it again (setup moving the old runners writes the config): the lock is given back when the outer hold ends.
// A saved sign-in is held by the same rules, with a file of its own (`takeLockFile`, `secrets/saved-sessions.ts`).

export interface Who {
  pid?: number;
  now?: () => number;
  alive?: (pid: number) => boolean;
  token?: () => string;
  /** Which boot of the computer this is (`bootOf`). */
  boot?: () => string;
  /** When the computer last started, in ms. */
  bootedAt?: () => number;
  /** Told once when a wait for the lock passes `SAY_WAIT_MS`. Default: one line on stderr. */
  waiting?: (holder: number) => void;
}

const SAY_WAIT_MS = 2_000;

/** Calls `waiting` once, the first time it is asked after the wait has passed `SAY_WAIT_MS`. */
function waitSayer(who: Who, now: () => number): (holder: number) => void {
  const since = now();
  let said = false;
  const waiting = who.waiting ?? ((holder: number): void => {
    process.stderr.write(`Waiting for another change of this computer’s runner to finish${holder > 0 ? ` (process ${String(holder)})` : ''}…\n`);
  });
  return (holder) => {
    if (said || now() - since <= SAY_WAIT_MS) return;
    said = true;
    waiting(holder);
  };
}

/** Whether a process is going. Permission refused still means it is. */
export function pidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (err) { return (err as NodeJS.ErrnoException).code === 'EPERM'; }
}

/** When this computer last started, in ms. */
export const bootedAt = (): number => Date.now() - uptime() * 1000;

let thisBoot: string | undefined;
/**
 * Which boot of the computer this is: the id the system gives each boot where it gives one (macOS, Linux), or else `t` and the time it started. Read once: it doesn't change
 * while a process runs. Read by full path, never through PATH: a service and a person's terminal often have different ones, and must read the same boot.
 */
export function bootOf(): string {
  if (thisBoot !== undefined) return thisBoot;
  let id: string | undefined;
  try {
    if (process.platform === 'linux') id = readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
    else if (process.platform === 'darwin') id = execFileSync('/usr/sbin/sysctl', ['-n', 'kern.bootsessionuuid'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5_000 }).trim();
  } catch {
    id = undefined;
  }
  thisBoot = id !== undefined && /^[0-9A-Za-z-]{8,64}$/.test(id) ? id : `t${String(Math.round(bootedAt()))}`;
  return thisBoot;
}

/** Two times a computer started, read a moment apart, differ by less than this; two boots, by more. */
const SAME_BOOT_MS = 120_000;

const isTime = (boot: string): boolean => /^t\d+$/.test(boot);

/** Whether two boots read the same way are the same one; undefined when one is an id and the other a start time, which says nothing either way. */
const sameBoot = (a: string, b: string): boolean | undefined => {
  if (isTime(a) && isTime(b)) return Math.abs(Number(a.slice(1)) - Number(b.slice(1))) <= SAME_BOOT_MS;
  if (isTime(a) !== isTime(b)) return undefined;
  return a === b;
};

export type Lock = { ok: true; release: () => void } | { ok: false; holder: number };

export const lockFileOf = (dir: string): string => join(dir, 'update.lock');

/** A file whose maker ended this long ago (writing it, or taking over, takes a moment) is left over from a crash, and removed. */
const STALE_TAKEOVER_MS = 30_000;

interface Holder { pid: number; at: number; token: string; boot?: string }

function holderOf(file: string): Holder | undefined {
  try {
    const j = JSON.parse(readFileSync(file, 'utf8')) as { pid?: unknown; at?: unknown; token?: unknown; boot?: unknown };
    return typeof j.pid === 'number' && typeof j.at === 'number'
      ? { pid: j.pid, at: j.at, token: typeof j.token === 'string' ? j.token : '', ...(typeof j.boot === 'string' ? { boot: j.boot } : {}) }
      : undefined;
  } catch {
    return undefined;
  }
}

const same = (a: Holder | undefined, b: Holder | undefined): boolean => a !== undefined && b !== undefined && a.pid === b.pid && a.token === b.token && a.at === b.at;

/** Makes `file` holding `holder`, only if it isn't there. */
function make(file: string, holder: Holder): boolean {
  try {
    writeFileSync(file, `${JSON.stringify(holder)}\n`, { flag: 'wx', mode: 0o600 });
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
    return false;
  }
}

/**
 * Removes `file` only if it is still the one found left over (`stillLeft` says so of the file moved aside): it is moved aside first, which only one process can do, and a file
 * that isn't the one found is put back where it was, unless another has been made there meanwhile.
 */
function removeLeftOver(file: string, token: string, stillLeft: (aside: string) => boolean): void {
  const aside = `${file}.${token}.aside`;
  try { renameSync(file, aside); } catch { return; }
  try {
    if (stillLeft(aside)) return;
    try { linkSync(aside, file); } catch { /* another was made meanwhile: that one stands */ }
  } finally {
    rmSync(aside, { force: true });
  }
}

/** The locks this process holds, by file: taken again by the same process id, they are counted, and the file goes when the count is back to none. */
const held = new Map<string, { pid: number; token: string; count: number }>();

/**
 * Whether a holder is still holding: its process is going, in this boot of the computer. Without a boot read the same way on both sides (an older runner's lock, or one side
 * couldn't read the id), it is from before this boot only if it was made before the computer started; when that can't be told either, a going process holds it.
 */
function holderGoing(h: Holder, who: Required<Pick<Who, 'alive' | 'boot' | 'bootedAt'>>): boolean {
  const same = h.boot !== undefined ? sameBoot(h.boot, who.boot()) : undefined;
  const before = same !== undefined ? !same : h.at < who.bootedAt() - SAME_BOOT_MS;
  return !before && who.alive(h.pid);
}

/** Takes the computer's lock in the config folder `dir`, or says who holds it. */
export function takeLock(dir: string, who: Who = {}): Lock {
  ownFolder(dir);
  return takeLockFile(lockFileOf(dir), who);
}

/** Takes the lock that is `file`, by the rules above, or says who holds it. Its folder must exist. */
export function takeLockFile(file: string, who: Who = {}): Lock {
  const pid = who.pid ?? process.pid;
  const now = who.now ?? Date.now;
  const check = { alive: who.alive ?? pidAlive, boot: who.boot ?? bootOf, bootedAt: who.bootedAt ?? bootedAt };
  // This process knows what it holds, and that is answered below. Its own id in any other lock is an ended process's: in a container each start may have the same one.
  const going = (h: Holder): boolean => h.pid !== pid && holderGoing(h, check);

  /** One hold of `hold`: the file goes when the last one is given back. */
  const holding = (hold: { pid: number; token: string; count: number }): Lock => {
    let released = false;
    return {
      ok: true,
      release: () => {
        if (released) return;
        released = true;
        if (--hold.count > 0) return;
        if (held.get(file) === hold) held.delete(file);
        if (holderOf(file)?.token === hold.token) rmSync(file, { force: true });
      },
    };
  };

  const mine = held.get(file);
  if (mine !== undefined && mine.pid === pid && holderOf(file)?.token === mine.token) {
    mine.count++;
    return holding(mine);
  }

  const me: Holder = { pid, at: now(), token: who.token?.() ?? randomBytes(12).toString('hex'), boot: check.boot() };
  const got = (): Lock => {
    const hold = { pid, token: me.token, count: 1 };
    held.set(file, hold);
    return holding(hold);
  };
  const ageOf = (path: string): number => { try { return now() - statSync(path).mtimeMs; } catch { return 0; } };

  for (let attempt = 0; attempt < 3; attempt++) {
    if (make(file, me)) return got();
    const seen = holderOf(file);
    if (seen === undefined) {
      // Being written this moment; or, a while after, left half written by a crash.
      if (ageOf(file) <= STALE_TAKEOVER_MS) return { ok: false, holder: 0 };
      removeLeftOver(file, me.token, (aside) => holderOf(aside) === undefined);
      continue;
    }
    if (going(seen)) return { ok: false, holder: seen.pid };

    // Its maker has ended, or made it before the computer last started. Taken over holding the takeover file, so that one process alone does it.
    const takeover = `${file}.takeover`;
    if (!make(takeover, me)) {
      const other = holderOf(takeover);
      if (other !== undefined && going(other)) return { ok: false, holder: other.pid };
      // Left over from a takeover that crashed: its maker has ended, and a takeover takes a moment.
      if (ageOf(takeover) > STALE_TAKEOVER_MS) {
        removeLeftOver(takeover, me.token, (aside) => { const now2 = holderOf(aside); return other === undefined ? now2 === undefined : same(now2, other); });
        continue;
      }
      return { ok: false, holder: other?.pid ?? 0 };
    }
    try {
      // Read again with the takeover file held: it is taken over only if it is still the one found ended.
      const now2 = holderOf(file);
      if (same(now2, seen) && !going(seen)) {
        rmSync(file, { force: true });
        if (make(file, me) && holderOf(file)?.token === me.token) return got();
      }
    } finally {
      if (holderOf(takeover)?.token === me.token) rmSync(takeover, { force: true });
    }
  }
  const last = holderOf(file);
  return { ok: false, holder: last?.pid ?? 0 };
}

/** Takes the lock, waiting up to `ms` for whoever holds it. Given up at once when `signal` is aborted. */
export async function waitForLock(dir: string, ms: number, sleep: (ms: number) => Promise<void>, who: Who = {}, signal?: AbortSignal): Promise<Lock> {
  const now = who.now ?? Date.now;
  const until = now() + ms;
  const say = waitSayer(who, now);
  for (;;) {
    const lock = takeLock(dir, who);
    if (lock.ok || now() >= until || signal?.aborted === true) return lock;
    say(lock.holder);
    await sleep(500);
  }
}

/** Another change of this computer's runner held the lock for longer than this call waited. */
export class LockBusy extends Error {
  constructor(readonly holder: number) {
    super(`Another change of this computer’s runner is under way${holder > 0 ? ` (process ${String(holder)})` : ''}. Run this again in a minute. If none is, run: hoike-runner unlock`);
    this.name = 'LockBusy';
  }
}

const pauseSync = (ms: number): void => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); };

/** How long a change of the config waits for the lock: an install holds it while npm runs, which may take minutes. */
export const CONFIG_WAIT_MS = 6 * 60_000;

/**
 * Runs `fn` holding the lock, waiting for it up to `ms`: for the short changes that are made in one go (a read, change and write of runner.json, setup's install), by a command a
 * person runs. Throws `LockBusy` when it stays held. The runner itself never waits this way: it would stop everything else it does meanwhile (`waitForLock`).
 */
export function withLockSync<T>(dir: string, fn: () => T, ms = CONFIG_WAIT_MS, who: Who = {}): T {
  const now = who.now ?? Date.now;
  const until = now() + ms;
  const say = waitSayer(who, now);
  for (;;) {
    const lock = takeLock(dir, who);
    if (lock.ok) {
      try { return fn(); } finally { lock.release(); }
    }
    if (now() >= until) throw new LockBusy(lock.holder);
    say(lock.holder);
    pauseSync(25 + Math.floor(Math.random() * 50));
  }
}

export type Unlocked =
  /** There was no lock. */
  | { kind: 'none' }
  /** The lock was left over (its process ended, or it was made before the computer last started) and is removed. */
  | { kind: 'removed'; holder: number }
  /** A runner process holds it now: an update is under way, and the lock is left. */
  | { kind: 'held'; holder: number };

/**
 * `hoike-runner unlock`: removes the lock when no update holds it. A lock whose process is going in this boot is left only if that process is a runner (`isRunner`): a process
 * id that another program has now says nothing of an update.
 */
export function unlock(dir: string, deps: Who & { isRunner: (pid: number) => boolean }): Unlocked {
  const file = lockFileOf(dir);
  const seen = holderOf(file);
  const exists = ((): boolean => { try { statSync(file); return true; } catch { return false; } })();
  if (!exists) return { kind: 'none' };
  const check = { alive: deps.alive ?? pidAlive, boot: deps.boot ?? bootOf, bootedAt: deps.bootedAt ?? bootedAt };
  if (seen !== undefined && holderGoing(seen, check) && deps.isRunner(seen.pid)) return { kind: 'held', holder: seen.pid };
  removeLeftOver(file, randomBytes(12).toString('hex'), (aside) => { const now = holderOf(aside); return seen === undefined ? now === undefined : same(now, seen); });
  const takeover = `${file}.takeover`;
  const other = holderOf(takeover);
  if (other === undefined || !holderGoing(other, check) || !deps.isRunner(other.pid)) {
    removeLeftOver(takeover, randomBytes(12).toString('hex'), (aside) => { const now = holderOf(aside); return other === undefined ? now === undefined : same(now, other); });
  }
  return { kind: 'removed', holder: seen?.pid ?? 0 };
}
