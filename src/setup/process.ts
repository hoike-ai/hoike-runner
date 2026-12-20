import { execFileSync, spawn } from 'node:child_process';
import { closeSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { askRunner, type Ask } from '../start/requests.js';
import { ownFolder, runnerLogOf, runnerPidOf } from './files.js';

// The runner that setup leaves running, where no service can be registered: `hoike-runner start`, detached in its own process group (so closing the terminal, or Claude Code
// exiting, doesn't stop it), with its process id in a pidfile. `hoike-runner stop` and `hoike-runner status` read that file. One runner serves every product set up here.

export type Started = { ok: true; pid: number } | { ok: false; said: string };

/** This computer's one runner. */
export interface Runner {
  /** Its log. */
  readonly logFile: string;
  /** The process id, while it runs. */
  running(): number | undefined;
  /** Starts it, or starts it again so it serves what the config says now. Resolves once it has either kept running for a moment (ok), or stopped, with what it said last. */
  start(): Promise<Started>;
  /** Stops it and waits for it, and unregisters its service. False when there was nothing to stop. */
  stop(): Promise<boolean>;
  /** Whether a service is registered that starts it again after a restart. */
  registered?(): boolean;
  /** Whether what runs it now is what `start` would set up. False replaces it. */
  current?(): boolean;
  /** False when what runs it now can't be reached from here, so it must not be started a second time. */
  canReplace?(): boolean;
  /**
   * Asks the runner that is going to serve what its config says now, without stopping it: every other product's jobs go on (`start/requests.ts`). False when none is going, or
   * it didn't take the request (a runner from before it could be asked), or took it and couldn't do it (`failed` hears why): then it is started again instead.
   */
  reload?(failed?: (why: string) => void): Promise<boolean>;
  /** Asks the runner that is going to start again as the copy installed, once no product holds a job. False as for `reload`. */
  restartWhenIdle?(): Promise<boolean>;
}

/** `reload` and `restartWhenIdle` for the runner whose config folder is `dir`. */
export function askingRunner(dir: string, running: () => number | undefined, sleep: (ms: number) => Promise<void>): Pick<Runner, 'reload' | 'restartWhenIdle'> {
  const asking = (what: Ask) => async (failed?: (why: string) => void): Promise<boolean> => running() !== undefined && askRunner(dir, what, { sleep, ...(failed !== undefined ? { failed } : {}) });
  return { reload: asking('reload'), restartWhenIdle: asking('restart') };
}

export interface RunnerProcessDeps {
  /** The runner's own entry point, run with this Node. */
  script: string;
  env: NodeJS.ProcessEnv;
  /** Where the detached runner runs from: not the project, so that it doesn't hold the folder. */
  cwd: string;
  /** The config folder: its pidfile and log are there. */
  dir: string;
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

/** The runner whose process id is in `pidFile`, while it runs. */
export function runningFrom(pidFile: string): number | undefined {
  const pid = readPid(pidFile);
  if (pid === undefined) return undefined;
  if (alive(pid) && isRunner(pid)) return pid;
  rmSync(pidFile, { force: true });
  return undefined;
}

/** Stops the runner whose process id is in `pidFile` and waits for it: this one, or one product's from before one runner served them all. */
export async function stopFrom(pidFile: string): Promise<boolean> {
  const pid = runningFrom(pidFile);
  if (pid === undefined) return false;
  const signal = (s: NodeJS.Signals): void => {
    try { process.kill(-pid, s); } catch { try { process.kill(pid, s); } catch { /* gone */ } }
  };
  signal('SIGTERM');
  for (let i = 0; i < 100 && alive(pid); i++) await sleep(100);
  if (alive(pid)) signal('SIGKILL');
  rmSync(pidFile, { force: true });
  return true;
}

export function runnerProcess(deps: RunnerProcessDeps): Runner {
  const pidFile = runnerPidOf(deps.dir);
  const logFile = runnerLogOf(deps.dir);
  return {
    logFile,
    running: () => runningFrom(pidFile),
    ...askingRunner(deps.dir, () => runningFrom(pidFile), sleep),

    async start() {
      await stopFrom(pidFile);
      ownFolder(join(logFile, '..'));
      ownFolder(join(pidFile, '..'));
      const run = deps.launch?.() ?? deps;
      // It reads every product's key from its file: none is in its environment.
      const env: NodeJS.ProcessEnv = { ...run.env };
      delete env['HOIKE_RUNNER_KEY'];
      delete env['HOIKE_RUNNER_KEY_FILE'];
      const log = openSync(logFile, 'a', 0o600);
      writeFileSync(log, `\n--- ${new Date().toISOString()} setup started the runner\n`);
      let child;
      try {
        child = spawn(process.execPath, [run.script, 'start'], { detached: true, stdio: ['ignore', log, log], env, cwd: deps.cwd });
      } finally {
        closeSync(log);
      }
      const pid = child.pid;
      if (pid === undefined) return { ok: false, said: 'The runner could not be started.' };
      writeFileSync(pidFile, `${String(pid)}\n`, { mode: 0o600 });
      // A runner with something to fix (no Chrome, an old Node) says so and stops within a second or two. One that is fine keeps going.
      const stopped = await Promise.race([
        new Promise<boolean>((resolve) => { child.once('exit', () => { resolve(true); }); }),
        sleep(4000).then(() => false),
      ]);
      child.unref();
      if (!stopped) return { ok: true, pid };
      rmSync(pidFile, { force: true });
      return { ok: false, said: tail(logFile) };
    },

    stop: () => stopFrom(pidFile),
  };
}
