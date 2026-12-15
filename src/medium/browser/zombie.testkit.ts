import { spawn, type ChildProcess } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { processState } from './session-kill.js';

// A real zombie, for the tests of the kill path. On the pod node is process 1 and collects only the processes it started itself, so a daemon or a Chrome that
// is killed stays in the process table as a zombie for good. Here the same thing is made with real processes and no browser: a "daemon" (a node process whose command line names
// agent-browser) is started by a parent that never collects its children (`sh` that then becomes `sleep`). Kill the daemon and it is a zombie of that parent, which `kill(pid, 0)`
// still finds. Nothing is signalled that this rig did not start.

export interface ZombieRig {
  dir: string;
  session: string;
  /** The process that never collects its children. */
  parent: ChildProcess;
  /** The fake daemon's pid, written to `<dir>/<session>.pid`. */
  daemonPid: number;
  /** A stand-in for the agent-browser binary: it logs each call to `callsLog` and exits 0 (a `close` that answers and leaves the daemon). */
  binary: string;
  callsLog: string;
  /** The environment for `closeAndKill`: the socket directory is this rig's. */
  env: NodeJS.ProcessEnv;
  /** What the stand-in binary was called with, one call per line. */
  calls(): string[];
  /** Kills what the rig started, and removes its directory. Safe to call twice. */
  cleanup(): Promise<void>;
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** Waits until `check` is true, or fails with `what`. */
export async function until(what: string, check: () => boolean | Promise<boolean>, ms = 10_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(25);
  }
}

export async function startZombieRig(session: string): Promise<ZombieRig> {
  const dir = mkdtempSync(join(tmpdir(), 'zombie-rig-'));
  const script = join(dir, 'agent-browser-fake.js');
  writeFileSync(script, 'setInterval(() => {}, 1000);\n');
  const callsLog = join(dir, 'calls.log');
  const binary = join(dir, 'agent-browser');
  writeFileSync(binary, `#!/bin/sh\necho "$@" >> '${callsLog}'\nexit 0\n`);
  chmodSync(binary, 0o755);
  // `$0` and `$1` are node and the script. The shell starts the daemon in the background, prints its pid, and becomes `sleep`, which never waits for anything.
  const parent = spawn('/bin/sh', ['-c', '"$0" "$1" & echo $!; exec sleep 600', process.execPath, script], {
    env: { ...process.env, AGENT_BROWSER_SESSION: session },
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  const daemonPid = await new Promise<number>((resolve, reject) => {
    parent.stdout!.once('data', (b: Buffer) => resolve(Number.parseInt(b.toString().trim(), 10)));
    parent.once('error', reject);
    parent.once('exit', () => reject(new Error('the rig\'s parent exited before it printed the daemon\'s pid')));
  });
  writeFileSync(join(dir, `${session}.pid`), String(daemonPid));
  await until('the fake daemon to run', async () => ['R', 'S'].includes((await processState(daemonPid))?.[0] ?? ''));
  let cleaned = false;
  return {
    dir, session, parent, daemonPid, binary, callsLog,
    env: { ...process.env, AGENT_BROWSER_SOCKET_DIR: dir },
    calls: () => (existsSync(callsLog) ? readFileSync(callsLog, 'utf8').split('\n').filter((l) => l !== '') : []),
    async cleanup() {
      if (cleaned) return;
      cleaned = true;
      try { process.kill(daemonPid, 'SIGKILL'); } catch { /* gone */ }
      try { parent.kill('SIGKILL'); } catch { /* gone */ }
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
