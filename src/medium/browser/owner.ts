import { execFile } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { processRunning } from './session-kill.js';

// Whose a folder is: the runner process that made it says so in a file there, so that a later one can tell what a runner that is gone left behind.

const OWNER = 'owner.json';

interface Owner { pid: number; started: string; host: string }

/** When a process started, as a number that no later process of the same id has, and that no time zone changes. Undefined: it is not there, or that can't be read. */
export async function startOf(pid: number): Promise<string | undefined> {
  if (existsSync('/proc/self/stat')) {
    // The 22nd field, counted after the name, which may hold spaces.
    return readFile(`/proc/${String(pid)}/stat`, 'utf8').then((t) => t.slice(t.lastIndexOf(')') + 2).split(' ')[19], () => undefined);
  }
  return new Promise((done) => { execFile('ps', ['-o', 'lstart=', '-p', String(pid)], { env: { ...process.env, LC_ALL: 'C', TZ: 'UTC' } }, (err, out) => {
    const at = err ? Number.NaN : Date.parse(`${out.trim()} UTC`);
    done(Number.isNaN(at) ? undefined : String(at / 1000));
  }); });
}

/** Says that the folder is this process's. `started`: what `startOf` said of it. */
export const ownFolderAs = (dir: string, started: string): void =>
  writeFileSync(join(dir, OWNER), JSON.stringify({ pid: process.pid, started, host: hostname() } satisfies Owner), { mode: 0o600 });

/**
 * Is the runner that made the folder gone? False when that can't be told: the folder is being made or isn't a runner's, or it is of another computer (a shared disk, another
 * container), whose processes can't be seen from here.
 */
export async function ownerGone(dir: string): Promise<boolean> {
  let owner: Owner;
  try { owner = JSON.parse(readFileSync(join(dir, OWNER), 'utf8')) as Owner; } catch { return false; }
  if (owner.host !== hostname() || !Number.isInteger(owner.pid)) return false;
  if (!await processRunning(owner.pid)) return true;
  const started = await startOf(owner.pid);
  return started !== undefined && started !== owner.started && /^\d+$/.test(owner.started);
}
