import { createHash } from 'node:crypto';
import { accessSync, chmodSync, constants, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { delimiter, dirname, join, resolve } from 'node:path';
import { AGENT_BROWSER_VERSION } from '../start/command.js';
import { configDirOf, ownFolder } from './files.js';
import type { Exec } from './service.js';

// The runner's own copy of itself, so that `hoike-runner` is a plain command and nothing is downloaded again for each use:
//
//   <config>/hoike-runner/app/                 the runner and the agent-browser it is verified against, copied from the run of setup
//   <config>/hoike-runner/app/installed.json   which build that is, and where the command was put
//   <config>/hoike-runner/app.previous/        the copy it replaced, kept for going back to
//   ~/.local/bin/hoike-runner                  a few lines of sh that run the copy (or in npm's global bin folder, when that is the one on PATH)

const MARK = '# hoike-runner command, written by hoike-runner setup';

export interface AppDeps {
  home: string;
  env: NodeJS.ProcessEnv;
  /** The entry point that is running now. */
  script: string;
  /** The Node that runs it. */
  node: string;
  exec: Exec;
  platform?: NodeJS.Platform;
  /** The agent-browser the package at `script` is verified against. Default: this runner's own. An update gives the new package's, read from its package.json. */
  agentBrowser?: string;
  /**
   * True: the new copy is made in `app.next` and the copy in use is left as it is, for a runner that is running jobs from it now. `switchToStaged` puts it in place, when the
   * runner is between jobs.
   */
  stage?: boolean;
  /** True: a new copy is made even when the same build is installed already (that copy stopped twice before it asked for work: what is in place may be what is broken). */
  again?: boolean;
}

export type Installed =
  /** Not run from an installed package (from source, or on Windows): nothing is copied. */
  | { kind: 'none' }
  | { kind: 'failed'; why: string; kept: boolean }
  | {
    kind: 'installed';
    /** The copy was made or replaced by this call: runners already going still run the old code. */
    changed: boolean;
    /** Made in `app.next`, not in place yet (`stage`). */
    staged?: boolean;
    command: string;
    /** Set when the command was not written: something else has that name. */
    notWritten?: string;
    /** The line that puts the command's folder on PATH, when it isn't. */
    pathLine?: string;
  };

export interface Package { root: string; name: string; bin: string; manifest: string }

const real = (path: string): string => { try { return realpathSync(path); } catch { return resolve(path); } };
const textOf = (path: string): string | undefined => { try { return readFileSync(path, 'utf8'); } catch { return undefined; } };

/** The package whose `hoike-runner` program `script` is. */
export function packageOf(script: string): Package | undefined {
  const at = real(script);
  for (let dir = dirname(at); dir !== dirname(dir); dir = dirname(dir)) {
    const manifest = textOf(join(dir, 'package.json'));
    if (manifest === undefined) continue;
    try {
      const p = JSON.parse(manifest) as { name?: unknown; bin?: Record<string, unknown> };
      const bin = p.bin?.['hoike-runner'];
      return typeof p.name === 'string' && typeof bin === 'string' && real(join(dir, bin)) === at ? { root: dir, name: p.name, bin, manifest } : undefined;
    } catch {
      return undefined;
    }
  }
  return undefined;
}

export const appDirOf = (env: NodeJS.ProcessEnv, home: string): string => join(configDirOf(env, home), 'app');
const recordOf = (app: string): { stamp?: string; command?: string } => {
  try { return JSON.parse(readFileSync(join(app, 'installed.json'), 'utf8')) as { stamp?: string; command?: string }; } catch { return {}; }
};

/** What a runner is started with: the installed copy when this run is of a package that has one, with its agent-browser first on PATH. */
export function launchOf(deps: Pick<AppDeps, 'env' | 'home' | 'script' | 'platform'>): { script: string; env: NodeJS.ProcessEnv } {
  const pkg = (deps.platform ?? process.platform) === 'win32' ? undefined : packageOf(deps.script);
  const app = appDirOf(deps.env, deps.home);
  const script = pkg === undefined ? undefined : join(app, 'node_modules', pkg.name, pkg.bin);
  if (script === undefined || !existsSync(script)) return { script: deps.script, env: deps.env };
  const bins = join(app, 'node_modules', '.bin');
  return { script, env: { ...deps.env, PATH: [bins, ...(deps.env['PATH'] ?? '').split(delimiter).filter((p) => p !== '' && p !== bins)].join(delimiter) } };
}

const shellQuoted = (s: string): string => `'${s.replace(/'/g, `'\\''`)}'`;

const isOurs = (file: string): boolean => {
  try { return lstatSync(file).isFile() && readFileSync(file, 'utf8').includes(MARK); } catch { return false; }
};
const there = (file: string): boolean => { try { lstatSync(file); return true; } catch { return false; } };

const writable = (dir: string): boolean => { try { accessSync(dir, constants.W_OK); return true; } catch { return false; } };

/** `~/.local/bin` when it is on PATH; else npm's global bin folder when that is on PATH and writable; else `~/.local/bin`, with the line to add. */
function commandFolder(deps: AppDeps): { dir: string; onPath: boolean } {
  const onPath = (deps.env['PATH'] ?? '').split(delimiter);
  const local = join(deps.home, '.local', 'bin');
  if (onPath.includes(local)) return { dir: local, onPath: true };
  const global = join(deps.env['npm_config_prefix']?.trim() || dirname(dirname(deps.node)), 'bin');
  if (onPath.includes(global) && writable(global)) return { dir: global, onPath: true };
  return { dir: local, onPath: false };
}

function writeCommand(deps: AppDeps, app: string, pkg: Package, before: string | undefined): { command: string; notWritten?: string; pathLine?: string } {
  const script = join(app, 'node_modules', pkg.name, pkg.bin);
  const { dir, onPath } = commandFolder(deps);
  const command = join(dir, 'hoike-runner');
  if (there(command) && !isOurs(command)) return { command: script, notWritten: `${command} is there already and isn’t setup’s, so it was left alone.` };
  mkdirSync(dir, { recursive: true });
  const fresh = `${command}.${String(process.pid)}.new`;
  writeFileSync(fresh, `#!/bin/sh\n${MARK}\nPATH=${shellQuoted(join(app, 'node_modules', '.bin'))}:"$PATH"\nexport PATH\nexec ${shellQuoted(deps.node)} ${shellQuoted(script)} "$@"\n`);
  chmodSync(fresh, 0o755);
  renameSync(fresh, command);
  // An earlier one in another folder would shadow this one, or be left behind.
  if (before !== undefined && before !== command && isOurs(before)) rmSync(before, { force: true });
  const shown = dir === join(deps.home, '.local', 'bin') ? '$HOME/.local/bin' : dir;
  return { command, ...(onPath ? {} : { pathLine: `export PATH="${shown}:$PATH"` }) };
}

/** A one-line version of what a program said, for a person. */
const said = (out: string, otherwise: string): string => out.replace(/\p{C}+/gu, ' ').slice(-300).trim() || otherwise;

/**
 * Runs the copy in `folder` once, with `--version`, the way the runner will run it (its agent-browser first on PATH). A copy that can't even do that (a dependency missing, a
 * broken install) is never put in place: it would stop at every start, before it could go back by itself. Undefined when it answered; else what it said.
 */
export function selfCheck(deps: Pick<AppDeps, 'exec' | 'node' | 'env'>, folder: string, pkg: Pick<Package, 'name' | 'bin'>): string | undefined {
  // Run in the new folder, with none of Hoʻike's settings, keys or secrets in its environment: it is asked only whether it loads.
  const env = Object.fromEntries(Object.entries(deps.env).filter(([name]) => !name.startsWith('HOIKE_')));
  const done = deps.exec(deps.node, [join(folder, 'node_modules', pkg.name, pkg.bin), '--version'], { env, cwd: folder });
  return done.code === 0 ? undefined : said(done.out, `it ended with code ${String(done.code)}`);
}

/**
 * Copies the running package, and the agent-browser beside it, into the app folder, and writes the `hoike-runner` command. The same build again is left as it is; another one
 * replaces it. The new copy is made beside the old one, run once (`selfCheck`) and moved into place, so a failed install leaves what was there. With `stage`, it is left in
 * `app.next` for `switchToStaged`.
 */
export function installApp(deps: AppDeps): Installed {
  if ((deps.platform ?? process.platform) === 'win32') return { kind: 'none' };
  const pkg = packageOf(deps.script);
  if (pkg === undefined) return { kind: 'none' };
  const app = appDirOf(deps.env, deps.home);
  const next = `${app}.next`;
  const script = join(app, 'node_modules', pkg.name, pkg.bin);
  const had = recordOf(app);
  const agentBrowser = deps.agentBrowser ?? AGENT_BROWSER_VERSION;
  const stamp = createHash('sha256').update(pkg.manifest).update(readFileSync(deps.script)).update(agentBrowser).digest('hex');
  const fromCopy = real(deps.script) === real(script);
  const current = fromCopy || (deps.again !== true && had.stamp === stamp && existsSync(script) && existsSync(join(app, 'node_modules', '.bin', 'agent-browser')));

  try {
    if (!current) {
      if (deps.stage === true && deps.again !== true && recordOf(next).stamp === stamp) {
        // Made already, and waiting to be put in place.
        return { kind: 'installed', changed: true, staged: true, ...writeCommand(deps, app, pkg, had.command) };
      }
      const fresh = `${app}.new`;
      rmSync(fresh, { recursive: true, force: true });
      ownFolder(fresh);
      // The agent-browser that came with this run, when it is the right one: then nothing is downloaded again.
      const beside = [join(pkg.root, 'node_modules', 'agent-browser'), join(pkg.root, '..', 'agent-browser'), join(pkg.root, '..', '..', 'agent-browser')]
        .find((dir) => (textOf(join(dir, 'package.json')) ?? '').includes(`"version": "${agentBrowser}"`));
      const done = deps.exec('npm', ['install', '--prefix', fresh, '--install-links', '--omit=dev', '--no-audit', '--no-fund', '--prefer-offline', pkg.root, beside ?? `agent-browser@${agentBrowser}`]);
      const made = done.code === 0 && existsSync(join(fresh, 'node_modules', pkg.name, pkg.bin));
      if (!made) {
        rmSync(fresh, { recursive: true, force: true });
        return { kind: 'failed', why: said(done.out, 'npm installed nothing'), kept: existsSync(script) };
      }
      const broken = selfCheck(deps, fresh, pkg);
      if (broken !== undefined) {
        rmSync(fresh, { recursive: true, force: true });
        return { kind: 'failed', why: `the new copy didn’t start (${broken})`, kept: existsSync(script) };
      }
      // Whatever was waiting in app.next is older than this: it goes.
      rmSync(next, { recursive: true, force: true });
      if (deps.stage === true) {
        writeFileSync(join(fresh, 'installed.json'), `${JSON.stringify({ stamp }, null, 2)}\n`, { mode: 0o600 });
        renameSync(fresh, next);
        return { kind: 'installed', changed: true, staged: true, ...writeCommand(deps, app, pkg, had.command) };
      }
      putInPlace(app, fresh);
    }
    const written = writeCommand(deps, app, pkg, had.command);
    writeFileSync(join(app, 'installed.json'), `${JSON.stringify({ stamp: fromCopy ? had.stamp : stamp, command: written.command }, null, 2)}\n`, { mode: 0o600 });
    return { kind: 'installed', changed: !current, ...written };
  } catch (err) {
    return { kind: 'failed', why: err instanceof Error ? err.message : 'error', kept: existsSync(script) };
  }
}

/** Moves `fresh` into place as `app`. The copy it replaces is kept as app.previous: an update that doesn't start goes back to it (`update/installs.ts`). */
function putInPlace(app: string, fresh: string): void {
  const old = `${app}.old`;
  const previous = `${app}.previous`;
  rmSync(old, { recursive: true, force: true });
  if (existsSync(previous)) renameSync(previous, old);
  if (existsSync(app)) renameSync(app, previous);
  renameSync(fresh, app);
  rmSync(old, { recursive: true, force: true });
}

/** Whether a copy is waiting in `app.next` to be put in place. */
export const stagedCopy = (env: NodeJS.ProcessEnv, home: string): boolean => recordOf(`${appDirOf(env, home)}.next`).stamp !== undefined;

/**
 * Puts the copy waiting in `app.next` in place, for the runner to start as it: called between jobs, holding the computer's lock. Keeps the command's record. False when there
 * was none.
 */
export function switchToStaged(env: NodeJS.ProcessEnv, home: string): boolean {
  const app = appDirOf(env, home);
  const next = `${app}.next`;
  const { stamp } = recordOf(next);
  if (stamp === undefined) return false;
  const { command } = recordOf(app);
  putInPlace(app, next);
  writeFileSync(join(app, 'installed.json'), `${JSON.stringify({ stamp, ...(command !== undefined ? { command } : {}) }, null, 2)}\n`, { mode: 0o600 });
  return true;
}

/** The command files setup wrote for this app folder, and the folders of the copy that are there. */
export function installedParts(env: NodeJS.ProcessEnv, home: string): { commands: string[]; folders: string[] } {
  const app = appDirOf(env, home);
  const commands = [...new Set([recordOf(app).command, join(home, '.local', 'bin', 'hoike-runner')])]
    .filter((c): c is string => c !== undefined && isOurs(c) && (textOf(c) ?? '').includes(shellQuoted(join(app, 'node_modules', '.bin'))));
  return { commands, folders: [app, `${app}.new`, `${app}.next`, `${app}.old`, `${app}.previous`, `${app}.bad`].filter(there) };
}
