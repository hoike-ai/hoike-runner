import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { abortableSleep } from '../../steps/wait.js';
import { ownFolderAs, ownerGone, startOf } from './owner.js';
import { isDeadState, listProcesses, treeTopDown } from './session-kill.js';

// The ordinary Chrome a person signs in with (`session/own-window.ts`), as a process. While it runs, its port gives whoever asks on this computer the person's session, and its profile
// holds it, so neither may outlive the runner:
//   - `end` ends it and deletes its folder, however the sign-in went;
//   - a small shell watches the runner through a pipe, which the system closes when the runner ends in any way, a kill included, and then does the same;
//   - a runner that starts ends what is left all the same (`sweepSignInChromes`): the watcher was killed too, or the computer went off.
//   <temporary folder>/hoike-sign-in-<random>/owner.json   whose it is
//   <temporary folder>/hoike-sign-in-<random>/profile      Chrome's profile

const FOLDER = /^hoike-sign-in-\w+$/;
const END_MS = 5_000;
/** Run with the id of Chrome's process group and the folder. It waits until its input ends. */
const WATCHER = 'cat >/dev/null; kill -s KILL -- "-$0"; sleep 1; rm -rf -- "$1"';

export interface SignInChrome {
  /** It ended by itself, or never started. */
  gone: Promise<'gone'>;
  /** Ends it at once: nothing of its profile is wanted. */
  end(): Promise<void>;
}

/** Starts Chrome with an empty profile of its own and `args`. */
export async function startSignInChrome(o: { chromePath: string; args: readonly string[]; env: NodeJS.ProcessEnv }): Promise<SignInChrome> {
  const folder = mkdtempSync(join(tmpdir(), 'hoike-sign-in-')); // mode 700
  ownFolderAs(folder, await startOf(process.pid) ?? '');
  const profile = join(folder, 'profile');
  mkdirSync(profile, { mode: 0o700 });
  const ownGroup = process.platform !== 'win32';
  const chrome = spawn(o.chromePath, [`--user-data-dir=${profile}`, ...o.args], { env: o.env, stdio: 'ignore', detached: ownGroup });
  const gone = new Promise<'gone'>((resolve) => { chrome.once('exit', () => resolve('gone')); chrome.once('error', () => resolve('gone')); });
  const watcher = ownGroup && chrome.pid !== undefined ? watch(chrome.pid, folder) : undefined;
  return {
    gone,
    async end() {
      if (chrome.pid !== undefined) {
        // The whole group: Chrome's own helpers hold the profile open too.
        try { if (ownGroup) process.kill(-chrome.pid, 'SIGKILL'); else chrome.kill('SIGKILL'); } catch { /* it is gone */ }
        await Promise.race([gone, abortableSleep(END_MS)]);
      }
      watcher?.();
      await rm(folder, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    },
  };
}

/** Answers what ends the watcher, once there is nothing left for it to do. */
function watch(group: number, folder: string): () => void {
  const watcher = spawn('/bin/sh', ['-c', WATCHER, String(group), folder], { stdio: ['pipe', 'ignore', 'ignore'], detached: true });
  watcher.on('error', () => undefined);
  watcher.stdin!.on('error', () => undefined);
  watcher.unref();
  return () => {
    // With the program it waits in.
    if (watcher.pid !== undefined) try { process.kill(-watcher.pid, 'SIGKILL'); } catch { /* it is gone */ }
    watcher.stdin!.destroy();
  };
}

/** Ends the sign-in windows that runners which are gone left open, and deletes their profiles. Answers how many processes that were. `base`: a seam for tests. */
export async function sweepSignInChromes(base = tmpdir()): Promise<number> {
  const ended = new Set<number>();
  for (const name of readdirSync(base)) {
    const folder = join(base, name);
    if (!FOLDER.test(name) || !await ownerGone(folder)) continue;
    let left = await chromeOf(folder);
    for (let round = 0; left.length > 0 && round < 6; round++) {
      for (const pid of left) { ended.add(pid); try { process.kill(pid, 'SIGKILL'); } catch { /* it is gone */ } }
      await abortableSleep(150);
      left = await chromeOf(folder);
    }
    // While one still runs, the folder says so to the next start.
    if (left.length === 0) rmSync(folder, { recursive: true, force: true });
  }
  return ended.size;
}

/** The processes that run on the folder's profile, and those under them. */
async function chromeOf(folder: string): Promise<number[]> {
  const all = (await listProcesses()).filter((p) => !isDeadState(p.state));
  return [...new Set(all.filter((p) => p.command.includes(`=${folder}/profile`)).flatMap((p) => treeTopDown(p.pid, all)).map((p) => p.pid))];
}
