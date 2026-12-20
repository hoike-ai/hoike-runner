import { randomBytes } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, rmSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { ownFolder, writePrivateFile } from '../setup/files.js';

// What other commands ask of the one runner while it runs, without stopping it, and what it is doing: files in <config>/hoike-runner/run/ that it looks at every few seconds.
//
//   run/reload-<id>    its config changed (setup, `stop --product`, `uninstall --product`): it serves what the config says now, adding and taking away products, and lets the
//                      jobs of a product it no longer serves finish. The other products' jobs go on.
//   run/restart-<id>   a new copy is waiting (`hoike-runner update`, setup): it starts again as it once no product holds a job.
//   run/<id>.done      the runner did what request <id> asked (a restart: it is waiting for its jobs to be over): what the command that asked waits for.
//   run/<id>.failed    the runner took request <id> and couldn't do it (it couldn't read its config, or it is stopping), with why: the command starts it again instead.
//   run/jobs.json      the jobs it holds now, for `hoike-runner update --now` to say which it cuts off.
//
// A request is taken by removing its file, which only one process can do: either the runner takes it, or the command that asked takes it back when the runner didn't in time.
// The runner looks at them once it is serving, so a request made while it starts is done as well: reading its config again changes nothing that is already so.

export type Ask = 'reload' | 'restart';

const REQUEST = /^(reload|restart)(?:-([0-9a-f]{8,64}))?$/;

const fileOf = (dir: string, what: Ask, id: string): string => join(dir, 'run', `${what}-${id}`);
const doneOf = (dir: string, id: string): string => join(dir, 'run', `${id}.done`);
const failedOf = (dir: string, id: string): string => join(dir, 'run', `${id}.failed`);

/** Leaves the request for the runner. Answers its id. */
export function ask(dir: string, what: Ask): string {
  ownFolder(join(dir, 'run'));
  const id = randomBytes(8).toString('hex');
  writePrivateFile(fileOf(dir, what, id), `${new Date().toISOString()}\n`);
  return id;
}

/** Removes `file`: true when this call did, false when it was gone already (taken by another). */
const takeFile = (file: string): boolean => {
  try { unlinkSync(file); return true; } catch { return false; }
};

/** What was asked, and how the runner says it did it, or couldn't. */
export interface Taken { reload: boolean; restart: boolean; done?: (what: Ask) => void; failed?: (what: Ask, why: string) => void }

/** The requests waiting, each taken away as it is read: what the runner does. `done` tells whoever asked that it is done; `failed`, that it couldn't do it, and why. */
export function take(dir: string): Taken {
  const got = { reload: false, restart: false };
  const ids: Record<Ask, string[]> = { reload: [], restart: [] };
  let names: string[];
  try { names = readdirSync(join(dir, 'run')); } catch { names = []; }
  for (const name of names) {
    const m = REQUEST.exec(name);
    if (m === null || !takeFile(join(dir, 'run', name))) continue;
    const what = m[1] as Ask;
    got[what] = true;
    if (m[2] !== undefined) ids[what].push(m[2]);
  }
  const answer = (what: Ask, fileOfId: (dir: string, id: string) => string, text: string): void => {
    for (const id of ids[what].splice(0)) { try { writePrivateFile(fileOfId(dir, id), text); } catch { /* whoever asked starts it again */ } }
  };
  return {
    ...got,
    done: (what) => { answer(what, doneOf, `${new Date().toISOString()}\n`); },
    failed: (what, why) => { answer(what, failedOf, `${why.replace(/\s+/g, ' ').slice(0, 500)}\n`); },
  };
}

/** What a `.failed` answer says, kept to one plain line. */
const reasonIn = (file: string): string | undefined => {
  try { return readFileSync(file, 'utf8').replace(/\p{C}/gu, ' ').trim().slice(0, 500) || 'no reason given'; } catch { return undefined; }
};

/** How often the runner looks. */
export const LOOK_EVERY_MS = 2_000;

/**
 * Asks the runner that is running and waits until it says it did it: true then. False when it didn't take the request within `waitMs` (a runner from before these requests, or
 * none): the request is taken back, and the caller starts it again instead. A request it took and didn't say it did within `doneMs` is false too (it stopped meanwhile). One it
 * says it couldn't do is false at once, and `failed` hears why.
 */
export async function askRunner(dir: string, what: Ask, deps: { sleep: (ms: number) => Promise<void>; waitMs?: number; doneMs?: number; failed?: (why: string) => void }): Promise<boolean> {
  const id = ask(dir, what);
  const request = fileOf(dir, what, id);
  const done = doneOf(dir, id);
  const failed = failedOf(dir, id);
  const waitMs = deps.waitMs ?? 5 * LOOK_EVERY_MS;
  const doneMs = deps.doneMs ?? 15 * LOOK_EVERY_MS;
  try {
    let taken = false;
    for (let waited = 0; ; waited += 250) {
      if (existsSync(done)) return true;
      const why = reasonIn(failed);
      if (why !== undefined) { deps.failed?.(why); return false; }
      if (!taken && waited >= waitMs) {
        // Taken back, unless the runner has taken it this moment.
        if (takeFile(request)) return false;
        taken = true;
      }
      if (waited >= waitMs + doneMs) return existsSync(done);
      await deps.sleep(250);
    }
  } finally {
    rmSync(done, { force: true });
    rmSync(failed, { force: true });
  }
}

export interface HeldJob { product: string; jobId: string; kind: string; since: string }

export const jobsFileOf = (dir: string): string => join(dir, 'run', 'jobs.json');

export function writeJobs(dir: string, jobs: readonly HeldJob[]): void {
  ownFolder(join(dir, 'run'));
  writePrivateFile(jobsFileOf(dir), `${JSON.stringify(jobs, null, 2)}\n`);
}

/** The jobs the runner said it holds. Only worth reading while it runs. */
export function heldJobs(dir: string): HeldJob[] {
  try {
    const j = JSON.parse(readFileSync(jobsFileOf(dir), 'utf8')) as unknown;
    return Array.isArray(j) ? (j as HeldJob[]).filter((h) => typeof h?.product === 'string' && typeof h.jobId === 'string' && typeof h.kind === 'string') : [];
  } catch {
    return [];
  }
}
