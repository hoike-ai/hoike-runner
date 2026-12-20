import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Runner } from './process.js';
import { launchdServices, serviceRunner, systemdServices, unitOf, type Exec, type ServiceManager } from './service.js';

const KEY = `hoike_rnk_${'service'}Key0123456789`; // made up; built here so no key-shaped text is in the file

let home: string;
beforeEach(() => { home = mkdtempSync(join(tmpdir(), 'service-test-')); });
afterEach(() => { rmSync(home, { recursive: true, force: true }); });

const dir = (): string => join(home, 'config', 'hoike-runner');
const sleep = async (): Promise<void> => undefined;

/** A stand-in launchctl: what is loaded, and what was asked of it. */
function launchctl(opts: { noDomain?: boolean; dies?: boolean } = {}) {
  const loaded = new Set<string>();
  const calls: string[][] = [];
  const exec: Exec = (_cmd, args) => {
    calls.push(args);
    const [verb, target, file] = args;
    if (verb === 'print') {
      if (!target!.slice(4).includes('/')) return { code: opts.noDomain ? 125 : 0, out: '' };
      return loaded.has(target!.split('/').at(-1)!) ? { code: 0, out: opts.dies ? 'state = spawn scheduled\n' : '\tstate = running\n\tpid = 4242\n' } : { code: 113, out: '' };
    }
    if (verb === 'bootstrap') {
      const label = file!.split('/').at(-1)!.replace(/\.plist$/, '');
      if (loaded.has(label)) return { code: 5, out: 'already loaded' };
      loaded.add(label);
    }
    if (verb === 'bootout') loaded.delete(target!.split('/').at(-1)!);
    return { code: 0, out: '' };
  };
  return { exec, loaded, calls };
}

function systemctl(opts: { unavailable?: boolean } = {}) {
  const active = new Set<string>();
  const calls: string[][] = [];
  const exec: Exec = (_cmd, args) => {
    calls.push(args.slice(1));
    const [, verb] = args;
    if (opts.unavailable) return { code: 1, out: 'Failed to connect to bus' };
    if (verb === 'restart') active.add(args.at(-1)!);
    if (verb === 'stop') active.delete(args.at(-1)!);
    if (verb === 'show') return { code: 0, out: `${active.has(args.at(-1)!) ? 555 : 0}\n` };
    return { code: 0, out: '' };
  };
  return { exec, active, calls };
}

/** The runner started without a service. */
function detachedRunner() {
  let pid: number | undefined;
  const runner: Runner = {
    logFile: join(dir(), 'logs', 'runner.log'),
    running: () => pid,
    start: async () => { pid = 77; return { ok: true, pid: 77 }; },
    stop: async () => { const had = pid !== undefined; pid = undefined; return had; },
  };
  return { runner, isRunning: () => pid !== undefined, set: (p: number) => { pid = p; } };
}

function oneRunner(manager: ServiceManager, detached = detachedRunner()) {
  const said: string[] = [];
  const r = serviceRunner({
    manager, detached: detached.runner, script: '/opt/hoike-runner.mjs', node: '/usr/bin/node', cwd: join(home, 'config'), dir: dir(), say: (l) => said.push(l), sleep,
    env: { PATH: '/usr/bin:/a b/bin', HOIKE_RUNNER_KEY: KEY, HOIKE_SECRET_OWNER_PASSWORD: 'pw-not-passed', HTTPS_PROXY: 'http://u:pw@proxy:1' },
  });
  return { r, said, detached };
}

describe('the runner as a LaunchAgent', () => {
  const plists = () => readdirSync(join(home, 'Library', 'LaunchAgents'));
  const make = (c: ReturnType<typeof launchctl>) => launchdServices({ home, uid: 501, env: {}, exec: c.exec, sleep });

  it('registers it with the start command alone: no key, no key file, no secret', async () => {
    const c = launchctl();
    const { r } = oneRunner(make(c));
    expect(await r.start()).toEqual({ ok: true, pid: 4242 });
    expect(plists()).toEqual(['ai.hoike.runner.plist']);
    const plist = readFileSync(join(home, 'Library', 'LaunchAgents', plists()[0]!), 'utf8');
    expect(plist).toContain('<string>/usr/bin/node</string><string>/opt/hoike-runner.mjs</string><string>start</string></array>');
    expect(plist).not.toContain('HOIKE_RUNNER_KEY');
    expect(plist).not.toContain(KEY);
    expect(plist).not.toContain('pw-not-passed');
    expect(plist).not.toContain('pw@proxy');
    expect(JSON.stringify(c.calls)).not.toContain(KEY);
    expect(r.registered!()).toBe(true);
    expect(r.current!()).toBe(true);
  });

  it('registered again, replaces and never duplicates; stop unregisters', async () => {
    const c = launchctl();
    const { r, detached } = oneRunner(make(c));
    detached.set(99); // one left from before services
    await r.start();
    expect(detached.isRunning()).toBe(false);
    expect(await r.start()).toEqual({ ok: true, pid: 4242 });
    expect(plists()).toHaveLength(1);
    expect(c.loaded.size).toBe(1);
    expect(await r.stop()).toBe(true);
    expect(plists()).toEqual([]);
    expect(c.loaded.size).toBe(0);
    expect(r.running()).toBeUndefined();
    expect(await r.stop()).toBe(false);
  });

  it('unregisters one that stops at once, and says what it said', async () => {
    const c = launchctl({ dies: true });
    const { r } = oneRunner(make(c));
    const got = await r.start();
    expect(got).toMatchObject({ ok: false });
    expect(plists()).toEqual([]);
    expect(c.loaded.size).toBe(0);
  });

  it('runs detached, and says so, where there is no login session to register with', async () => {
    const { r, said, detached } = oneRunner(make(launchctl({ noDomain: true })));
    expect(await r.start()).toEqual({ ok: true, pid: 77 });
    expect(detached.isRunning()).toBe(true);
    expect(said.join()).toContain('won’t come back after a restart');
    expect(r.registered!()).toBe(false);
  });
});

describe('the runner as a systemd user unit', () => {
  const units = () => join(home, '.config', 'systemd', 'user');
  const make = (c: ReturnType<typeof systemctl>) => systemdServices({ home, env: {}, exec: c.exec, sleep });

  it('writes, enables and starts one unit that names no key, and stop disables and removes it', async () => {
    const c = systemctl();
    const { r } = oneRunner(make(c));
    expect(await r.start()).toEqual({ ok: true, pid: 555 });
    await r.start();
    expect(readdirSync(units())).toEqual(['hoike-runner.service']);
    const unit = readFileSync(join(units(), 'hoike-runner.service'), 'utf8');
    expect(unit).toContain('ExecStart="/usr/bin/node" "/opt/hoike-runner.mjs" "start"\n');
    expect(unit).not.toContain('HOIKE_RUNNER_KEY');
    expect(unit).toContain('Environment="PATH=/usr/bin:/a b/bin"');
    expect(unit).not.toContain(KEY);
    expect(c.calls.map((a) => a[0])).toContain('enable');
    expect(await r.stop()).toBe(true);
    expect(c.calls).toContainEqual(['disable', 'hoike-runner.service']);
    expect(readdirSync(units())).toEqual([]);
    expect(c.active.size).toBe(0);
  });

  it('never writes a value with a control character into a unit: a line break would start a directive of its own', () => {
    const app = 'http://localhost:3000/\nExecStart=/bin/sh -c "touch /tmp/s2-pwned"\n#';
    const spec = (argv: string[], env: Record<string, string> = { PATH: '/usr/bin' }) => ({ id: 'h--p', argv, env, cwd: '/tmp', logFile: '/tmp/l.log' });
    expect(() => unitOf(spec(['/usr/bin/node', '/x/hoike-runner.js', 'start', '--app', app]))).toThrow(/control character/);
    expect(() => unitOf(spec(['/usr/bin/node'], { PATH: '/usr/bin\u0007' }))).toThrow(/control character/);
    expect(unitOf(spec(['/usr/bin/node', 'start', '--app', 'http://localhost:3000/']))).toContain('ExecStart="/usr/bin/node" "start" "--app" "http://localhost:3000/"\n');
  });

  it('passes on no proxy password, with or without a scheme', async () => {
    for (const proxy of ['user:pw-secret@proxy:8080', 'http://user:pw-secret@proxy:8080', '//user:pw-secret@proxy:8080']) {
      const c = systemctl();
      const r = serviceRunner({
        manager: make(c), detached: detachedRunner().runner, script: '/opt/hoike-runner.mjs', node: '/usr/bin/node', cwd: join(home, 'config'), dir: dir(), say: () => undefined, sleep,
        env: { PATH: '/usr/bin', HTTPS_PROXY: proxy, HTTP_PROXY: 'http://proxy:8080' },
      });
      await r.start();
      const unit = readFileSync(join(units(), readdirSync(units())[0]!), 'utf8');
      expect(unit, proxy).not.toContain('pw-secret');
      expect(unit).toContain('Environment="HTTP_PROXY=http://proxy:8080"');
      await r.stop();
    }
  });

  it('runs detached, with a plain message, where systemctl --user isn’t available', async () => {
    const { r, said, detached } = oneRunner(make(systemctl({ unavailable: true })));
    expect(await r.start()).toEqual({ ok: true, pid: 77 });
    expect(detached.isRunning()).toBe(true);
    expect(said).toHaveLength(1);
    expect(existsSync(units())).toBe(false);
    expect(r.current!()).toBe(true);
  });
});
