import { execFileSync, spawn } from 'node:child_process';
import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { ownFolder, runnerLogOf } from './files.js';
import { askingRunner, type Runner, type Started } from './process.js';

// The runner as a per-user service, so that it comes back after a restart of the computer: a LaunchAgent on macOS, a systemd user unit on Linux.
// The service file names the key file and never holds the key. Where neither can be used, the runner is started as a detached process, as before.

/** Set for a runner a service manager started: what a person has to fix then exits 0, so that it isn't started again and again. */
export const SERVICE_MARK = 'HOIKE_RUNNER_SERVICE';

export interface ServiceSpec {
  /** `<host>--<product>`: the same place always gets the same service, so registering replaces and never duplicates. */
  id: string;
  argv: string[];
  env: Record<string, string>;
  cwd: string;
  logFile: string;
}

export interface ServiceManager {
  /** Whether this computer can register one right now. */
  available(): boolean;
  registered(id: string): boolean;
  /** Every runner service there is a file for, whatever setup still remembers. */
  installed(): Array<{ id: string; file: string }>;
  /** Whether the registered service runs exactly this command. */
  runs(spec: ServiceSpec): boolean;
  /** The process id, while it runs. */
  pid(id: string): number | undefined;
  /** Writes the service file, registers it and starts it. */
  install(spec: ServiceSpec): Promise<{ ok: true } | { ok: false; why: string }>;
  /**
   * Stops it and unregisters it. False when nothing was registered. `fileFirst`: its file is removed before it is stopped, for the service whose own process asks (stopping it
   * ends that process, and the file must not outlive it). `self`: that process asks, so the stop is asked for and not waited for: waiting, it would hold up its own end until
   * the service manager killed it.
   */
  uninstall(id: string, opts?: { fileFirst?: boolean; self?: boolean }): Promise<boolean>;
}

/** Runs a command and waits for it. `how`: its environment and folder, when not this process's. */
export type Exec = (command: string, args: string[], how?: { env?: NodeJS.ProcessEnv; cwd?: string }) => { code: number; out: string };

export const runCommand: Exec = (command, args, how) => {
  try {
    return { code: 0, out: execFileSync(command, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 30_000, ...how }) };
  } catch (err) {
    const e = err as { status?: number | null; stdout?: string; stderr?: string; message: string };
    return { code: e.status ?? 1, out: `${e.stderr ?? ''}${e.stdout ?? ''}`.trim() || e.message };
  }
};

export interface ManagerDeps {
  home: string; env: NodeJS.ProcessEnv; exec: Exec; sleep: (ms: number) => Promise<void>;
  /** Runs a command in a process of its own, not waited for. Default: spawned detached, in its own session. */
  detached?: (command: string, args: string[]) => void;
}

const spawnDetached = (command: string, args: string[]): void => {
  try {
    const child = spawn(command, args, { detached: true, stdio: 'ignore' });
    child.on('error', () => undefined);
    child.unref();
  } catch { /* the service manager stops it all the same once its file is gone */ }
};

const read = (file: string): string | undefined => {
  try { return readFileSync(file, 'utf8'); } catch { return undefined; }
};

/** The ids of the service files in `dir`. */
const idsIn = (dir: string, prefix: string, suffix: string): string[] => {
  try {
    return readdirSync(dir).filter((n) => n.startsWith(prefix) && n.endsWith(suffix)).map((n) => n.slice(prefix.length, -suffix.length)).sort();
  } catch {
    return [];
  }
};

const writeService =(file: string, text: string): void => {
  mkdirSync(dirname(file), { recursive: true });
  rmSync(file, { force: true });
  writeFileSync(file, text, { mode: 0o600 });
};

// ---- macOS

/** The one runner's service. Before one runner served every product, each had its own: `ai.hoike.runner.<place>` and `hoike-runner-<place>.service`. */
export const ONE = 'runner';
export const LABEL = 'ai.hoike.runner';
export const LABEL_PREFIX = `${LABEL}.`;

const xml = (s: string): string => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const str = (s: string): string => `<string>${xml(s)}</string>`;
const programArguments = (argv: string[]): string => `<key>ProgramArguments</key>\n  <array>${argv.map(str).join('')}</array>`;

export const plistOf = (label: string, spec: ServiceSpec): string => `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>${str(label)}
  ${programArguments(spec.argv)}
  <key>EnvironmentVariables</key>
  <dict>${Object.entries(spec.env).map(([k, v]) => `<key>${xml(k)}</key>${str(v)}`).join('')}</dict>
  <key>WorkingDirectory</key>${str(spec.cwd)}
  <key>StandardOutPath</key>${str(spec.logFile)}
  <key>StandardErrorPath</key>${str(spec.logFile)}
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key>
  <dict><key>SuccessfulExit</key><false/></dict>
  <key>ThrottleInterval</key><integer>60</integer>
</dict>
</plist>
`;

export function launchdServices(deps: ManagerDeps & { uid: number; labelPrefix?: string }): ServiceManager {
  const domain = `gui/${String(deps.uid)}`;
  const prefix = deps.labelPrefix ?? LABEL_PREFIX;
  const label = (id: string): string => (id === ONE ? prefix.replace(/\.$/, '') : `${prefix}${id}`);
  const file = (id: string): string => join(deps.home, 'Library', 'LaunchAgents', `${label(id)}.plist`);
  const agents = join(deps.home, 'Library', 'LaunchAgents');
  const print = (id: string): { code: number; out: string } => deps.exec('launchctl', ['print', `${domain}/${label(id)}`]);

  /** Takes it out of launchd and waits until it is gone: registering again too soon fails. */
  const bootout = async (id: string): Promise<boolean> => {
    if (print(id).code !== 0) return false;
    deps.exec('launchctl', ['bootout', `${domain}/${label(id)}`]);
    for (let i = 0; i < 100 && print(id).code === 0; i++) await deps.sleep(100);
    return true;
  };

  return {
    available: () => deps.exec('launchctl', ['print', domain]).code === 0,
    registered: (id) => existsSync(file(id)),
    installed: () => [...(existsSync(file(ONE)) ? [ONE] : []), ...idsIn(agents, prefix, '.plist').filter((id) => id !== '' && id !== ONE)].map((id) => ({ id, file: file(id) })),
    runs: (spec) => read(file(spec.id))?.includes(programArguments(spec.argv)) === true,
    pid: (id) => {
      const got = print(id);
      const pid = got.code === 0 ? /^\s*pid = (\d+)$/m.exec(got.out)?.[1] : undefined;
      return pid === undefined ? undefined : Number(pid);
    },
    async install(spec) {
      await bootout(spec.id);
      writeService(file(spec.id), plistOf(label(spec.id), spec));
      deps.exec('launchctl', ['enable', `${domain}/${label(spec.id)}`]);
      const done = deps.exec('launchctl', ['bootstrap', domain, file(spec.id)]);
      if (done.code === 0) return { ok: true };
      rmSync(file(spec.id), { force: true });
      return { ok: false, why: done.out };
    },
    async uninstall(id, opts) {
      const had = existsSync(file(id));
      if (opts?.fileFirst === true || opts?.self === true) rmSync(file(id), { force: true });
      if (opts?.self === true) {
        // launchctl bootout waits until the process has ended, and the process is this one: a process of its own asks, and this one goes on to end.
        const loaded = print(id).code === 0;
        if (loaded) (deps.detached ?? spawnDetached)('launchctl', ['bootout', `${domain}/${label(id)}`]);
        return loaded || had;
      }
      const loaded = await bootout(id);
      rmSync(file(id), { force: true });
      return loaded || had;
    },
  };
}

// ---- Linux

/**
 * A value inside double quotes in a unit file. `%` starts a specifier there, and `$` a variable in a command. A control character is refused, never escaped: a line break would end
 * the directive and start another.
 */
const quoted = (s: string, command: boolean): string => {
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(s)) throw new Error('a value for the service has a control character in it, so no service file was written');
  const out = s.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/%/g, '%%');
  return `"${command ? out.replace(/\$/g, '$$$$') : out}"`;
};
const execStart = (argv: string[]): string => `ExecStart=${argv.map((a) => quoted(a, true)).join(' ')}`;

export const unitOf = (spec: ServiceSpec): string => `[Unit]
Description=Hoike runner${spec.id === ONE ? '' : ` (${spec.id})`}

[Service]
${execStart(spec.argv)}
${Object.entries(spec.env).map(([k, v]) => `Environment=${quoted(`${k}=${v}`, false)}`).join('\n')}
WorkingDirectory=${spec.cwd.replace(/%/g, '%%')}
StandardOutput=append:${spec.logFile.replace(/%/g, '%%')}
StandardError=append:${spec.logFile.replace(/%/g, '%%')}
Restart=on-failure
RestartSec=60

[Install]
WantedBy=default.target
`;

export function systemdServices(deps: ManagerDeps): ServiceManager {
  const name = (id: string): string => (id === ONE ? 'hoike-runner.service' : `hoike-runner-${id}.service`);
  const file = (id: string): string => join(deps.env['XDG_CONFIG_HOME']?.trim() || join(deps.home, '.config'), 'systemd', 'user', name(id));
  const ctl = (...args: string[]): { code: number; out: string } => deps.exec('systemctl', ['--user', ...args]);
  const uninstall = async (id: string, opts?: { fileFirst?: boolean; self?: boolean }): Promise<boolean> => {
    if (!existsSync(file(id))) return false;
    // Disabled first either way: that takes its link out of default.target, so it doesn't start at the next login.
    ctl('disable', name(id));
    if (opts?.fileFirst === true || opts?.self === true) { rmSync(file(id), { force: true }); ctl('daemon-reload'); }
    // Its own process asks: the stop is queued and not waited for, and this process ends meanwhile.
    if (opts?.self === true) ctl('stop', '--no-block', name(id));
    else ctl('stop', name(id));
    rmSync(file(id), { force: true });
    ctl('daemon-reload');
    return true;
  };

  return {
    available: () => ctl('show-environment').code === 0,
    registered: (id) => existsSync(file(id)),
    installed: () => [...(existsSync(file(ONE)) ? [ONE] : []), ...idsIn(dirname(file(ONE)), 'hoike-runner-', '.service').filter((id) => id !== ONE)].map((id) => ({ id, file: file(id) })),
    runs: (spec) => read(file(spec.id))?.includes(`${execStart(spec.argv)}\n`) === true,
    pid: (id) => {
      const got = ctl('show', '--property=MainPID', '--value', name(id));
      const pid = got.code === 0 ? Number(got.out.trim()) : 0;
      return Number.isInteger(pid) && pid > 1 ? pid : undefined;
    },
    async install(spec) {
      writeService(file(spec.id), unitOf(spec));
      for (const args of [['daemon-reload'], ['enable', name(spec.id)], ['restart', name(spec.id)]]) {
        const done = ctl(...args);
        if (done.code !== 0) { await uninstall(spec.id); return { ok: false, why: done.out }; }
      }
      return { ok: true };
    },
    uninstall,
  };
}

// ---- the runner, as a service

/** What a runner needs from the environment setup ran in: a service manager starts it with almost none of it. Nothing secret is on this list. */
const PASSED_ON = ['PATH', 'CHROME_PATH', 'AGENT_BROWSER_EXECUTABLE_PATH', 'XDG_CONFIG_HOME', 'HOIKE_RUNNER_SETTINGS', 'HOIKE_SECRETS_FILE', 'NODE_EXTRA_CA_CERTS', 'HTTPS_PROXY', 'HTTP_PROXY', 'NO_PROXY'];

const passedOn = (env: NodeJS.ProcessEnv): Record<string, string> => Object.fromEntries(PASSED_ON.flatMap((k) => {
  const v = env[k];
  // A proxy address may carry a password, and a key has no business here whatever it was put in.
  // A user name and password before the host, with a scheme or without one (`user:pass@proxy:8080`, which a proxy variable may be).
  // eslint-disable-next-line no-control-regex
  if (v === undefined || v === '' || /[\u0000-\u001f\u007f]/.test(v) || v.includes('hoike_rnk_') || /\/\/[^/]*:[^/]*@/.test(v) || /^(?:[a-z][a-z0-9+.-]*:)?(?:\/\/)?[^/?#\s]*@/i.test(v)) return [];
  return [[k, v]];
}));

export interface ServiceRunnerDeps {
  /** Absent where there is no kind of service to register (Windows). */
  manager: ServiceManager | undefined;
  /** The same runner, started without a service. */
  detached: Runner;
  /** The runner's own entry point, run with this Node. */
  script: string;
  node: string;
  env: NodeJS.ProcessEnv;
  cwd: string;
  /** The config folder: its log is there. */
  dir: string;
  say: (line: string) => void;
  sleep: (ms: number) => Promise<void>;
  /** Read at each use, when what to run can change while this process runs (setup installing a copy). Default: `script` and `env`. */
  launch?: () => { script: string; env: NodeJS.ProcessEnv };
}

/** This computer's one runner, as a service: `hoike-runner start` with no arguments, which serves every product in the config and reads each key from its file. */
export function serviceRunner(deps: ServiceRunnerDeps): Runner {
  const { manager, detached } = deps;
  const logFile = runnerLogOf(deps.dir);
  const specOf = (): ServiceSpec => {
    const run = deps.launch?.() ?? deps;
    return { id: ONE, argv: [deps.node, run.script, 'start'], env: { ...passedOn(run.env), [SERVICE_MARK]: '1' }, cwd: deps.cwd, logFile };
  };
  const fallBack = (why: string): Promise<Started> => {
    deps.say(`${why} The runner runs in the background instead, and won’t come back after a restart of this computer: run setup again then.`);
    return detached.start();
  };

  const running = (): number | undefined => (manager?.registered(ONE) === true ? manager.pid(ONE) : undefined) ?? detached.running();
  return {
    logFile,
    running,
    ...askingRunner(deps.dir, running, deps.sleep),
    registered: () => manager?.registered(ONE) === true,
    canReplace: () => manager === undefined || !manager.registered(ONE) || manager.available(),
    current: () => {
      // Where no service can be registered, a runner that is going is as good as it gets.
      if (manager === undefined || !manager.available()) return true;
      return manager.runs(specOf());
    },

    async start() {
      // One runner: whatever runs it now goes first. Registering the service again restarts it.
      await detached.stop();
      if (manager === undefined) return fallBack('This system has no per-user service that setup knows how to register.');
      if (!manager.available()) {
        return fallBack(process.platform === 'linux' ? 'systemctl --user isn’t available here, so no service was registered.' : 'No service could be registered from this session.');
      }
      ownFolder(join(logFile, '..'));
      const log = openSync(logFile, 'a', 0o600);
      writeFileSync(log, `\n--- ${new Date().toISOString()} setup registered the runner\n`);
      closeSync(log);
      const done = await manager.install(specOf());
      if (!done.ok) return fallBack(`The service couldn’t be registered (${done.why.replace(/\p{C}+/gu, ' ').slice(0, 200)}).`);
      // A runner with something to fix says so and stops within a second or two. One that is fine keeps going.
      await deps.sleep(4000);
      const pid = manager.pid(ONE);
      if (pid !== undefined) return { ok: true, pid };
      const said = read(logFile)?.trim().split('\n').slice(-3).join('\n') ?? '';
      await manager.uninstall(ONE);
      return { ok: false, said };
    },

    async stop() {
      const unregistered = manager === undefined ? false : await manager.uninstall(ONE);
      const stopped = await detached.stop();
      return unregistered || stopped;
    },
  };
}

/**
 * The runners from before one runner served every product: their services (unregistered and their files removed) and the ones started without a service (stopped). `last`: a
 * service to take away after all the others, the one whose process is doing this (taking it away ends this process). Answers what was taken away, in words.
 */
export async function retireOldRunners(deps: { manager: ServiceManager | undefined; dir: string; stop: (pidFile: string) => Promise<boolean>; last?: string }): Promise<string[]> {
  const gone: string[] = [];
  const pidFiles = (() => { try { return readdirSync(join(deps.dir, 'run')).filter((n) => n.endsWith('.pid') && n !== 'runner.pid'); } catch { return []; } })();
  for (const n of pidFiles) if (await deps.stop(join(deps.dir, 'run', n))) gone.push(`the runner for ${n.slice(0, -'.pid'.length)} started without a service`);
  const old = (deps.manager?.installed() ?? []).filter((s) => s.id !== ONE);
  for (const s of [...old.filter((o) => o.id !== deps.last), ...old.filter((o) => o.id === deps.last)]) {
    if (await deps.manager!.uninstall(s.id, s.id === deps.last ? { fileFirst: true, self: true } : {})) gone.push(`the service ${s.file}`);
  }
  return gone;
}
