import { randomBytes } from 'node:crypto';
import { linkSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { ownFolder, writePrivateFile } from '../setup/files.js';
import { SecretsError, isStored, parseSecretsFile, secretStoreOf, type FileEntry, type NamedSecret } from './store.js';

// The one way the secrets file is changed: read, changed and written whole while a lock beside it is held, so that two writers never lose each other's change. The writers may be
// replicas of one runner that share a volume, each in a container of its own. So the lock says nothing of processes or clocks, which mean nothing to another container: it holds a
// random mark, and whoever waits takes it over once it saw the same mark for `LEFT_OVER_MS` by its own watch. What is done while it is held takes a moment: a secure store, which can
// take long, is never asked meanwhile.

export interface SecretsFile { path: string; ownFolder: boolean }
export type FileEntries = Record<string, FileEntry>;

/** A lock that stays this long was left by a writer that crashed. */
const LEFT_OVER_MS = 5_000;
/** How long a change waits for its turn. */
const WAIT_MS = 30_000;
const PAUSE_MS = 50;

export interface LockTimes { leftOverMs?: number; waitMs?: number; /** Write the file though nothing changed, to know that it can be. */ rewrite?: boolean }

/** A folder others may change could have the file swapped under the runner. Throws `SecretsError`. Nothing where there are no users (Windows). */
export function checkFolder(folder: string): void {
  if (typeof process.getuid !== 'function') return;
  let mode: number;
  try { mode = statSync(folder).mode; } catch { throw new SecretsError(`The folder ${folder} could not be read.`); }
  if ((mode & 0o022) !== 0) throw new SecretsError(`The folder ${folder} can be changed by other users, so a secrets file there isn’t safe. Use a folder only you can change.`);
}

/** The file's secrets; none when it is not there yet. Throws `SecretsError`. */
export function readSecretsFile(path: string): FileEntries {
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return {};
    throw new SecretsError(`The secrets file ${path} could not be read.`);
  }
  return parseSecretsFile(text, path);
}

interface Lock { held: () => boolean; release: () => void }

/** Takes the lock when it is free, or left over; else undefined, and is asked again. */
function lockOf(path: string, leftOverMs: number): () => Lock | undefined {
  const lock = `${path}.lock`;
  const mark = randomBytes(12).toString('hex');
  const read = (file: string): string | undefined => { try { return readFileSync(file, 'utf8'); } catch { return undefined; } };
  let seen: { mark: string; since: number } | undefined;
  return () => {
    try {
      writeFileSync(lock, mark, { flag: 'wx', mode: 0o600 });
      const held = (): boolean => read(lock) === mark;
      return { held, release: () => { if (held()) rmSync(lock, { force: true }); } };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
    }
    const now = read(lock);
    if (now === undefined) return undefined;
    if (seen?.mark !== now) { seen = { mark: now, since: performance.now() }; return undefined; }
    if (performance.now() - seen.since < leftOverMs) return undefined;
    // Moved aside first, which only one waiter can do. One that was made meanwhile goes back.
    const aside = `${lock}.${mark}`;
    try { renameSync(lock, aside); } catch { return undefined; }
    if (read(aside) !== seen.mark) { try { linkSync(aside, lock); } catch { /* another was made meanwhile: that one stands */ } }
    rmSync(aside, { force: true });
    seen = undefined;
    return undefined;
  };
}

/** One change, with the lock held. What `change` throws leaves the file as it was. */
function changed<T>(where: SecretsFile, change: (all: FileEntries) => T, rewrite: boolean, held: () => boolean): T {
  const all = readSecretsFile(where.path);
  const before = JSON.stringify(all);
  const out = change(all);
  if (!rewrite && JSON.stringify(all) === before) return out;
  secretStoreOf(Object.fromEntries(Object.entries(all).filter((e): e is [string, string | NamedSecret] => !isStored(e[1]))));
  // This writer may have stood still so long that another took the lock over: then the file isn't its to write any more.
  if (!held()) throw busy(where.path);
  writePrivateFile(where.path, `${JSON.stringify(all, null, 2)}\n`);
  return out;
}

const busy = (path: string): SecretsError => new SecretsError(`The secrets file ${path} is being changed by another runner or command. Try again in a minute.`);

/**
 * Changes the file: `change` edits what it is given, which is written whole to a new file of mode 600 and moved into place. For a command a person runs: it waits without letting anything
 * else go on. Throws `SecretsError` for a file or a value that can't be used, and the system's own error when the file can't be written.
 */
export function changeSecretsFile<T>(where: SecretsFile, change: (all: FileEntries) => T, times: LockTimes = {}): T {
  if (where.ownFolder) ownFolder(dirname(where.path));
  const take = lockOf(where.path, times.leftOverMs ?? LEFT_OVER_MS);
  const until = performance.now() + (times.waitMs ?? WAIT_MS);
  for (;;) {
    const lock = take();
    if (lock !== undefined) { try { return changed(where, change, times.rewrite === true, lock.held); } finally { lock.release(); } }
    if (performance.now() >= until) throw busy(where.path);
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, PAUSE_MS);
  }
}

/** The same for the runner itself, whose other jobs go on while it waits. */
export async function changeSecretsFileSoon<T>(where: SecretsFile, change: (all: FileEntries) => T, times: LockTimes = {}): Promise<T> {
  if (where.ownFolder) ownFolder(dirname(where.path));
  const take = lockOf(where.path, times.leftOverMs ?? LEFT_OVER_MS);
  const until = performance.now() + (times.waitMs ?? WAIT_MS);
  for (;;) {
    const lock = take();
    if (lock !== undefined) { try { return changed(where, change, times.rewrite === true, lock.held); } finally { lock.release(); } }
    if (performance.now() >= until) throw busy(where.path);
    await new Promise((r) => setTimeout(r, PAUSE_MS));
  }
}
