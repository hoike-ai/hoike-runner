import { execFileSync, spawn } from 'node:child_process';
import { closeSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ownFolder, type Place } from './files.js';

// The runner that setup leaves running: `hoike-runner start`, detached in its own process group (so closing the terminal, or Claude Code exiting, doesn't stop it), with its
// process id in a pidfile. `hoike-runner stop` and `hoike-runner status` read that file.

export interface Runners {
  /** The process id, while the runner for this place runs. */
  running(place: Place): number | undefined;
  /** Starts it. Resolves once it has either kept running for a moment (ok), or stopped, with what it said last. */
  start(place: Place, input: { hoike: string; app: string }): Promise<{ ok: true; pid: number } | { ok: false; said: string }>;
  /** Stops it and waits for it, and unregisters its service. False when there was nothing to stop. */
  stop(place: Place): Promise<boolean>;
  /** Whether a service is registered that starts it again after a restart. */
  registered?(place: Place): boolean;
  /** Whether what runs it now is what `start` would set up. False replaces it. */
  current?(place: Place, input: { hoike: string; app: string }): boolean;
  /** False when what runs it now can't be reached from here, so it must not be started a second time. */
  canReplace?(place: Place): boolean;
}

export interface RunnerProcessDeps {
  /** The runner's own entry point, run with this Node. */
  script: string;
  env: NodeJS.ProcessEnv;
  /** Where the detached runner runs from: not the project, so that it doesn't hold the folder. */
  cwd: string;
  /** Read at each start, when what to run can change while this process runs (setup installing a copy). Default: `script` and `env`. */
  launch?: () => { script: string; env: NodeJS.ProcessEnv };
}

const readPid = (file: string): number | undefined => {
  try {
    const n = Number(readFileSync(file, 'utf8').trim());
    return Number.isInteger(n) && n > 1 ? n : undefined;
  } catch {
    return undefined;
  }
};

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
};

/** Is that process ours, a runner started by setup? A process id can be used again after a restart: never signal a stranger. */
const isRunner = (pid: number): boolean => {
  try {
    const command = execFileSync('ps', ['-o', 'command=', '-p', String(pid)], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    return /hoike-runner/.test(command) && /\sstart(\s|$)/.test(command);
  } catch {
    return false;
  }
};

const tail = (file: string): string => {
  try {
    return readFileSync(file, 'utf8').trim().split('\n').slice(-3).join('\n');
  } catch {
    return '';
  }
};

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

export function runnerProcesses(deps: RunnerProcessDeps): Runners {
  const running = (place: Place): number | undefined => {
    const pid = readPid(place.pidFile);
    if (pid === undefined) return undefined;
    if (alive(pid) && isRunner(pid)) return pid;
    rmSync(place.pidFile, { force: true });
    return undefined;
  };

  return {
    running,

    async start(place, { hoike, app }) {
      ownFolder(join(place.logFile, '..'));
      ownFolder(join(place.pidFile, '..'));
      const run = deps.launch?.() ?? deps;
      const env: NodeJS.ProcessEnv = { ...run.env, HOIKE_RUNNER_KEY_FILE: place.keyFile };
      delete env['HOIKE_RUNNER_KEY'];
      const log = openSync(place.logFile, 'a', 0o600);
      writeFileSync(log, `\n--- ${new Date().toISOString()} setup started the runner for ${app}\n`);
      let child;
      try {
        child = spawn(process.execPath, [run.script, 'start', '--hoike', hoike, '--app', app], { detached: true, stdio: ['ignore', log, log], env, cwd: deps.cwd });
      } finally {
        closeSync(log);
      }
      const pid = child.pid;
      if (pid === undefined) return { ok: false, said: 'The runner could not be started.' };
      writeFileSync(place.pidFile, `${String(pid)}\n`, { mode: 0o600 });
      // A runner with something to fix (no Chrome, an old Node) says so and stops within a second or two. One that is fine keeps going.
      const stopped = await Promise.race([
        new Promise<boolean>((resolve) => { child.once('exit', () => { resolve(true); }); }),
        sleep(4000).then(() => false),
      ]);
      child.unref();
      if (!stopped) return { ok: true, pid };
      rmSync(place.pidFile, { force: true });
      return { ok: false, said: tail(place.logFile) };
    },

    async stop(place) {
      const pid = running(place);
      if (pid === undefined) return false;
      const signal = (s: NodeJS.Signals): void => {
        try { process.kill(-pid, s); } catch { try { process.kill(pid, s); } catch { /* gone */ } }
      };
      signal('SIGTERM');
      for (let i = 0; i < 100 && alive(pid); i++) await sleep(100);
      if (alive(pid)) signal('SIGKILL');
      rmSync(place.pidFile, { force: true });
      return true;
    },
  };
}
