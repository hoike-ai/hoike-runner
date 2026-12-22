import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AGENT_BROWSER_VERSION } from '../start/command.js';
import { appDirOf, installApp, installedParts, launchOf, stagedCopy, switchToStaged, type AppDeps } from './app.js';
import type { Exec } from './service.js';
import { runUninstall } from './uninstall.js';

// A temporary HOME; `npm` is a fake call that lays down what a real install would.

let home: string;
beforeEach(() => { home = realpathSync(mkdtempSync(join(tmpdir(), 'app-test-'))); });
afterEach(() => { rmSync(home, { recursive: true, force: true }); });

const put = (file: string, text: string): void => { mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, text); };
const local = (): string => join(home, '.local', 'bin');
const command = (): string => join(local(), 'hoike-runner');

/** The package as `npx` unpacks it, with its agent-browser beside it; answers the entry point. */
function download(name: string, code: string): string {
  const root = join(home, name, 'node_modules');
  put(join(root, '@hoike', 'runner', 'package.json'), JSON.stringify({ name: '@hoike/runner', bin: { 'hoike-runner': './bin/hoike-runner.mjs' } }));
  put(join(root, '@hoike', 'runner', 'bin', 'hoike-runner.mjs'), code);
  put(join(root, 'agent-browser', 'package.json'), `{\n  "version": "${AGENT_BROWSER_VERSION}"\n}`);
  return join(root, '@hoike', 'runner', 'bin', 'hoike-runner.mjs');
}

function npm(opts: { fails?: boolean } = {}) {
  const calls: string[][] = [];
  const exec: Exec = (_command, args) => {
    // The new copy, run once: one whose code says "crash" stops at once, as a copy missing a dependency does.
    if (args.at(-1) === '--version') return readFileSync(args[0]!, 'utf8').includes('crash') ? { code: 1, out: 'Error [ERR_MODULE_NOT_FOUND]: Cannot find package \'zod\'' } : { code: 0, out: '0.2.0' };
    calls.push(args);
    if (opts.fails === true) return { code: 1, out: 'npm error ENOSPC' };
    const to = args[args.indexOf('--prefix') + 1]!;
    const from = args.at(-2)!;
    put(join(to, 'node_modules', '@hoike', 'runner', 'bin', 'hoike-runner.mjs'), readFileSync(join(from, 'bin', 'hoike-runner.mjs'), 'utf8'));
    put(join(to, 'node_modules', '@hoike', 'runner', 'package.json'), readFileSync(join(from, 'package.json'), 'utf8'));
    put(join(to, 'node_modules', '.bin', 'agent-browser'), '');
    return { code: 0, out: '' };
  };
  return { exec, calls };
}

const deps = (script: string, exec: Exec, over: Partial<AppDeps> = {}): AppDeps => ({ home, env: { PATH: `${local()}:/usr/bin` }, script, node: '/opt/node/bin/node', exec, platform: 'linux', ...over });
const copied = (): string => join(appDirOf({}, home), 'node_modules', '@hoike', 'runner', 'bin', 'hoike-runner.mjs');

describe('the runner’s installed copy', () => {
  it('copies the running package and the agent-browser beside it, and writes a command that runs the copy', () => {
    const n = npm();
    const script = download('npx1', 'one');
    expect(installApp(deps(script, n.exec))).toEqual({ kind: 'installed', changed: true, command: command() });
    // Both from folders already on this computer: nothing is downloaded again.
    expect(n.calls[0]!.slice(-2)).toEqual([join(home, 'npx1', 'node_modules', '@hoike', 'runner'), join(home, 'npx1', 'node_modules', '@hoike', 'runner', '..', '..', 'agent-browser')]);
    expect(n.calls[0]).toContain('--install-links');
    expect(readFileSync(copied(), 'utf8')).toBe('one');
    expect(statSync(command()).mode & 0o777).toBe(0o755);
    expect(readFileSync(command(), 'utf8')).toContain(`exec '/opt/node/bin/node' '${copied()}' "$@"`);
    const run = launchOf({ env: { PATH: '/usr/bin' }, home, script, platform: 'linux' });
    expect(run.script).toBe(copied());
    expect(run.env['PATH']).toBe(`${join(appDirOf({}, home), 'node_modules', '.bin')}:/usr/bin`);
  });

  it('keeps the same build, and replaces the copy with another one', () => {
    const n = npm();
    installApp(deps(download('npx1', 'one'), n.exec));
    expect(installApp(deps(download('npx2', 'one'), n.exec))).toMatchObject({ changed: false });
    expect(installApp(deps(copied(), n.exec))).toMatchObject({ changed: false });
    expect(n.calls).toHaveLength(1);
    expect(installApp(deps(download('npx3', 'two'), n.exec))).toMatchObject({ changed: true });
    expect(readFileSync(copied(), 'utf8')).toBe('two');
    expect(existsSync(`${appDirOf({}, home)}.old`)).toBe(false);
  });

  it('keeps the copy it had when npm fails', () => {
    installApp(deps(download('npx1', 'one'), npm().exec));
    expect(installApp(deps(download('npx2', 'two'), npm({ fails: true }).exec))).toMatchObject({ kind: 'failed', kept: true, why: 'npm error ENOSPC' });
    expect(readFileSync(copied(), 'utf8')).toBe('one');
    expect(existsSync(`${appDirOf({}, home)}.new`)).toBe(false);
  });

  it('says the line to add when no folder for it is on PATH, and leaves a command that isn’t its own', () => {
    const script = download('npx1', 'one');
    expect(installApp(deps(script, npm().exec, { env: { PATH: '/usr/bin' } }))).toMatchObject({ command: command(), pathLine: 'export PATH="$HOME/.local/bin:$PATH"' });
    writeFileSync(command(), 'someone else’s');
    expect(installApp(deps(script, npm().exec))).toMatchObject({ command: copied(), notWritten: expect.stringContaining('left alone') });
    expect(readFileSync(command(), 'utf8')).toBe('someone else’s');
  });

  it('uses npm’s global bin folder when that is what is on PATH', () => {
    const global = join(home, 'npm-global', 'bin');
    mkdirSync(global, { recursive: true });
    chmodSync(global, 0o755);
    const got = installApp(deps(download('npx1', 'one'), npm().exec, { env: { PATH: global, npm_config_prefix: join(home, 'npm-global') } }));
    expect(got).toEqual({ kind: 'installed', changed: true, command: join(global, 'hoike-runner') });
  });

  it('copies nothing when the runner is run from source', () => {
    const script = join(home, 'src', 'bin', 'hoike-runner.ts');
    put(script, '');
    put(join(home, 'src', 'package.json'), JSON.stringify({ name: '@hoike/runner', bin: { 'hoike-runner': './dist/bin/hoike-runner.js' } }));
    const n = npm();
    expect(installApp(deps(script, n.exec))).toEqual({ kind: 'none' });
    expect(launchOf({ env: {}, home, script, platform: 'linux' }).script).toBe(script);
    expect(n.calls).toHaveLength(0);
  });

  it('is removed by uninstall, with its command', async () => {
    installApp(deps(download('npx1', 'one'), npm().exec));
    const lines: string[] = [];
    const code = await runUninstall({
      argv: ['--yes'], env: { PATH: local() }, cwd: home, home, say: (l) => lines.push(l), interactive: false, confirm: async () => undefined, fetch, services: undefined, version: '0.2.0',
      claude:{ find: () => undefined, localEntry: () => undefined, removeMcp: () => ({ ok: true }) } as never,
    });
    expect(code).toBe(0);
    expect(existsSync(command())).toBe(false);
    expect(existsSync(appDirOf({}, home))).toBe(false);
    expect(installedParts({}, home)).toEqual({ commands: [], folders: [] });
    expect(lines.join('\n')).toContain('Deleted the hoike-runner command');
  });

  it('runs the new copy in its own folder with none of Hoʻike’s settings in its environment', () => {
    const n = npm();
    const seen: Array<{ env?: NodeJS.ProcessEnv; cwd?: string }> = [];
    const exec: Exec = (c, a, how) => { if (a.at(-1) === '--version') seen.push(how ?? {}); return n.exec(c, a, how); };
    const secret = `made-up-${String(Date.now())}`;
    installApp(deps(download('npx1', 'one'), exec, { env: { PATH: `${local()}:/usr/bin`, HOIKE_RUNNER_KEY: secret, HOIKE_SECRET_PASSWORD: secret } }));
    expect(seen).toHaveLength(1);
    expect(seen[0]!.env).toEqual({ PATH: `${local()}:/usr/bin` });
    expect(seen[0]!.cwd).toBe(`${appDirOf({}, home)}.new`);
  });

  it('runs the new copy once before it is put in place, and keeps the one before when it doesn’t start', () => {
    installApp(deps(download('npx1', 'one'), npm().exec));
    const got = installApp(deps(download('npx2', 'crash'), npm().exec));
    expect(got).toEqual({ kind: 'failed', why: 'the new copy didn’t start (Error [ERR_MODULE_NOT_FOUND]: Cannot find package \'zod\')', kept: true });
    expect(readFileSync(copied(), 'utf8')).toBe('one');
    expect(existsSync(`${appDirOf({}, home)}.new`)).toBe(false);
    expect(existsSync(`${appDirOf({}, home)}.previous`)).toBe(false);
  });

  it('staged, leaves the copy in use alone until it is switched, between jobs', () => {
    installApp(deps(download('npx1', 'one'), npm().exec));
    const n = npm();
    expect(installApp(deps(download('npx2', 'two'), n.exec, { stage: true }))).toMatchObject({ kind: 'installed', changed: true, staged: true });
    expect(readFileSync(copied(), 'utf8')).toBe('one');
    expect(stagedCopy({}, home)).toBe(true);
    // Staged again: nothing is made again.
    expect(installApp(deps(download('npx3', 'two'), n.exec, { stage: true }))).toMatchObject({ staged: true });
    expect(n.calls).toHaveLength(1);
    expect(switchToStaged({}, home)).toBe(true);
    expect(readFileSync(copied(), 'utf8')).toBe('two');
    expect(readFileSync(join(`${appDirOf({}, home)}.previous`, 'node_modules', '@hoike', 'runner', 'bin', 'hoike-runner.mjs'), 'utf8')).toBe('one');
    expect(stagedCopy({}, home)).toBe(false);
    expect(switchToStaged({}, home)).toBe(false);
    // The command still runs the copy in place.
    expect(readFileSync(command(), 'utf8')).toContain(copied());
  });

  it('an install in place drops a copy left waiting in app.next: it is older', () => {
    installApp(deps(download('npx1', 'one'), npm().exec));
    installApp(deps(download('npx2', 'two'), npm().exec, { stage: true }));
    installApp(deps(download('npx3', 'three'), npm().exec));
    expect(stagedCopy({}, home)).toBe(false);
    expect(readFileSync(copied(), 'utf8')).toBe('three');
  });

  it('installs an update with the agent-browser the new package pins, from npm when none of that version is beside it', () => {
    const n = npm();
    const script = download('update1', 'new');
    expect(installApp(deps(script, n.exec, { agentBrowser: '0.99.1' }))).toMatchObject({ kind: 'installed', changed: true });
    expect(n.calls[0]!.at(-1)).toBe('agent-browser@0.99.1');
    expect(readFileSync(copied(), 'utf8')).toBe('new');
  });
});
