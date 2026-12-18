import { execFileSync } from 'node:child_process';
import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { ownFolder, type Place } from './files.js';
import type { Runners } from './process.js';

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
  /** Stops it and unregisters it. False when nothing was registered. */
  uninstall(id: string): Promise<boolean>;
}

export type Exec = (command: string, args: string[]) => { code: number; out: string };

export const runCommand: Exec = (command, args) => {
  try {
    return { code: 0, out: execFileSync(command, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 30_000 }) };
  } catch (err) {
    const e = err as { status?: number | null; stdout?: string; stderr?: string; message: string };
    return { code: e.status ?? 1, out: `${e.stderr ?? ''}${e.stdout ?? ''}`.trim() || e.message };
  }
};

export interface ManagerDeps { home: string; env: NodeJS.ProcessEnv; exec: Exec; sleep: (ms: number) => Promise<void> }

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

export const LABEL_PREFIX = 'ai.hoike.runner.';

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
  const label = (id: string): string => `${deps.labelPrefix ?? LABEL_PREFIX}${id}`;
  const file = (id: string): string => join(deps.home, 'Library', 'LaunchAgents', `${label(id)}.plist`);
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
    installed: () => idsIn(join(deps.home, 'Library', 'LaunchAgents'), label(''), '.plist').map((id) => ({ id, file: file(id) })),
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
    async uninstall(id) {
      const loaded = await bootout(id);
      const had = existsSync(file(id));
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
Description=Hoike runner (${spec.id})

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
  const name = (id: string): string => `hoike-runner-${id}.service`;
  const file = (id: string): string => join(deps.env['XDG_CONFIG_HOME']?.trim() || join(deps.home, '.config'), 'systemd', 'user', name(id));
  const ctl = (...args: string[]): { code: number; out: string } => deps.exec('systemctl', ['--user', ...args]);
  const uninstall = async (id: string): Promise<boolean> => {
    if (!existsSync(file(id))) return false;
    ctl('disable', '--now', name(id));
    rmSync(file(id), { force: true });
    ctl('daemon-reload');
    return true;
  };

  return {
    available: () => ctl('show-environment').code === 0,
    registered: (id) => existsSync(file(id)),
    installed: () => idsIn(dirname(file('x')), 'hoike-runner-', '.service').map((id) => ({ id, file: file(id) })),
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
  detached: Runners;
  /** The runner's own entry point, run with this Node. */
  script: string;
  node: string;
  env: NodeJS.ProcessEnv;
  cwd: string;
  say: (line: string) => void;
  sleep: (ms: number) => Promise<void>;
  /** Read at each use, when what to run can change while this process runs (setup installing a copy). Default: `script` and `env`. */
  launch?: () => { script: string; env: NodeJS.ProcessEnv };
}

export function serviceRunners(deps: ServiceRunnerDeps): Runners {
  const { manager, detached } = deps;
  const specOf = (place: Place, { hoike, app }: { hoike: string; app: string }): ServiceSpec => {
    const run = deps.launch?.() ?? deps;
    return {
      id: place.name,
      argv: [deps.node, run.script, 'start', '--hoike', hoike, '--app', app],
      env: { ...passedOn(run.env), HOIKE_RUNNER_KEY_FILE: place.keyFile, [SERVICE_MARK]: '1' },
      cwd: deps.cwd,
      logFile: place.logFile,
    };
  };
  const fallBack = (place: Place, input: { hoike: string; app: string }, why: string): ReturnType<Runners['start']> => {
    deps.say(`${why} The runner runs in the background instead, and won’t come back after a restart of this computer: run setup again then.`);
    return detached.start(place, input);
  };

  return {
    running: (place) => (manager?.registered(place.name) === true ? manager.pid(place.name) : undefined) ?? detached.running(place),
    registered: (place) => manager?.registered(place.name) === true,
    canReplace: (place) => manager === undefined || !manager.registered(place.name) || manager.available(),
    current: (place, input) => {
      // Where no service can be registered, a runner that is going is as good as it gets.
      if (manager === undefined || !manager.available()) return true;
      return manager.runs(specOf(place, input));
    },

    async start(place, input) {
      // One runner for a place: whatever runs it now goes first.
      await detached.stop(place);
      if (manager === undefined) return fallBack(place, input, 'This system has no per-user service that setup knows how to register.');
      if (!manager.available()) {
        return fallBack(place, input, process.platform === 'linux' ? 'systemctl --user isn’t available here, so no service was registered.' : 'No service could be registered from this session.');
      }
      ownFolder(join(place.logFile, '..'));
      const log = openSync(place.logFile, 'a', 0o600);
      writeFileSync(log, `\n--- ${new Date().toISOString()} setup registered the runner for ${input.app}\n`);
      closeSync(log);
      const done = await manager.install(specOf(place, input));
      if (!done.ok) return fallBack(place, input, `The service couldn’t be registered (${done.why.replace(/\p{C}+/gu, ' ').slice(0, 200)}).`);
      // A runner with something to fix says so and stops within a second or two. One that is fine keeps going.
      await deps.sleep(4000);
      const pid = manager.pid(place.name);
      if (pid !== undefined) return { ok: true, pid };
      const said = read(place.logFile)?.trim().split('\n').slice(-3).join('\n') ?? '';
      await manager.uninstall(place.name);
      return { ok: false, said };
    },

    async stop(place) {
      const unregistered = manager === undefined ? false : await manager.uninstall(place.name);
      const stopped = await detached.stop(place);
      return unregistered || stopped;
    },
  };
}
