import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { placeOf, writeKeyFile } from './files.js';
import type { Runners } from './process.js';
import { launchdServices, serviceRunners, systemdServices, unitOf, type Exec, type ServiceManager } from './service.js';

const KEY = `hoike_rnk_${'service'}Key0123456789`; // made up; built here so no key-shaped text is in the file
const INPUT = { hoike: 'https://hoike.example.com', app: 'http://localhost:3000' };

let home: string;
beforeEach(() => { home = mkdtempSync(join(tmpdir(), 'service-test-')); });
afterEach(() => { rmSync(home, { recursive: true, force: true }); });

const place = () => placeOf(join(home, 'config', 'hoike-runner'), new URL(INPUT.hoike), 'shop');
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
    if (verb === 'disable') active.delete(args.at(-1)!);
    if (verb === 'show') return { code: 0, out: `${active.has(args.at(-1)!) ? 555 : 0}\n` };
    return { code: 0, out: '' };
  };
  return { exec, active, calls };
}

function detachedRunners() {
  const pids = new Set<string>();
  const runners: Runners = {
    running: (p) => (pids.has(p.name) ? 77 : undefined),
    start: async (p) => { pids.add(p.name); return { ok: true, pid: 77 }; },
    stop: async (p) => pids.delete(p.name),
  };
  return { runners, pids };
}

function runners(manager: ServiceManager, detached = detachedRunners()) {
  const said: string[] = [];
  const r = serviceRunners({
    manager, detached: detached.runners, script: '/opt/hoike-runner.mjs', node: '/usr/bin/node', cwd: join(home, 'config'), say: (l) => said.push(l), sleep,
    env: { PATH: '/usr/bin:/a b/bin', HOIKE_RUNNER_KEY: KEY, HOIKE_SECRET_OWNER_PASSWORD: 'pw-not-passed', HTTPS_PROXY: 'http://u:pw@proxy:1' },
  });
  return { r, said, detached };
}

describe('the runner as a LaunchAgent', () => {
  const plists = () => readdirSync(join(home, 'Library', 'LaunchAgents'));
  const make = (c: ReturnType<typeof launchctl>) => launchdServices({ home, uid: 501, env: {}, exec: c.exec, sleep });

  it('registers it with the start command and the key file’s path, never the key', async () => {
    writeKeyFile(place().keyFile, KEY);
    const c = launchctl();
    const { r } = runners(make(c));
    expect(await r.start(place(), INPUT)).toEqual({ ok: true, pid: 4242 });
    expect(plists()).toEqual([`ai.hoike.runner.${place().name}.plist`]);
    const plist = readFileSync(join(home, 'Library', 'LaunchAgents', plists()[0]!), 'utf8');
    expect(plist).toContain('<string>/usr/bin/node</string><string>/opt/hoike-runner.mjs</string><string>start</string><string>--hoike</string><string>https://hoike.example.com</string><string>--app</string><string>http://localhost:3000</string>');
    expect(plist).toContain(`<key>HOIKE_RUNNER_KEY_FILE</key><string>${place().keyFile}</string>`);
    expect(plist).not.toContain(KEY);
    expect(plist).not.toContain('pw-not-passed');
    expect(plist).not.toContain('pw@proxy');
    expect(JSON.stringify(c.calls)).not.toContain(KEY);
    expect(r.registered!(place())).toBe(true);
    expect(r.current!(place(), INPUT)).toBe(true);
    expect(r.current!(place(), { ...INPUT, app: 'http://localhost:4000' })).toBe(false);
  });

  it('registered again, replaces and never duplicates; stop unregisters', async () => {
    const c = launchctl();
    const { r, detached } = runners(make(c));
    detached.pids.add(place().name); // one left from before services
    await r.start(place(), INPUT);
    expect(detached.pids.size).toBe(0);
    expect(await r.start(place(), { ...INPUT, app: 'http://localhost:4000' })).toEqual({ ok: true, pid: 4242 });
    expect(plists()).toHaveLength(1);
    expect(c.loaded.size).toBe(1);
    expect(await r.stop(place())).toBe(true);
    expect(plists()).toEqual([]);
    expect(c.loaded.size).toBe(0);
    expect(r.running(place())).toBeUndefined();
    expect(await r.stop(place())).toBe(false);
  });

  it('unregisters one that stops at once, and says what it said', async () => {
    const c = launchctl({ dies: true });
    const { r } = runners(make(c));
    writeKeyFile(place().keyFile, KEY);
    const got = await r.start(place(), INPUT);
    expect(got).toMatchObject({ ok: false });
    expect(plists()).toEqual([]);
    expect(c.loaded.size).toBe(0);
  });

  it('runs detached, and says so, where there is no login session to register with', async () => {
    const { r, said, detached } = runners(make(launchctl({ noDomain: true })));
    expect(await r.start(place(), INPUT)).toEqual({ ok: true, pid: 77 });
    expect(detached.pids.size).toBe(1);
    expect(said.join()).toContain('won’t come back after a restart');
    expect(r.registered!(place())).toBe(false);
  });
});

describe('the runner as a systemd user unit', () => {
  const units = () => join(home, '.config', 'systemd', 'user');
  const make = (c: ReturnType<typeof systemctl>) => systemdServices({ home, env: {}, exec: c.exec, sleep });

  it('writes, enables and starts a unit that names the key file, and stop removes it', async () => {
    writeKeyFile(place().keyFile, KEY);
    const c = systemctl();
    const { r } = runners(make(c));
    expect(await r.start(place(), INPUT)).toEqual({ ok: true, pid: 555 });
    await r.start(place(), INPUT);
    expect(readdirSync(units())).toEqual([`hoike-runner-${place().name}.service`]);
    const unit = readFileSync(join(units(), readdirSync(units())[0]!), 'utf8');
    expect(unit).toContain('ExecStart="/usr/bin/node" "/opt/hoike-runner.mjs" "start" "--hoike" "https://hoike.example.com" "--app" "http://localhost:3000"');
    expect(unit).toContain(`Environment="HOIKE_RUNNER_KEY_FILE=${place().keyFile}"`);
    expect(unit).toContain('Environment="PATH=/usr/bin:/a b/bin"');
    expect(unit).not.toContain(KEY);
    expect(c.calls.map((a) => a[0])).toContain('enable');
    expect(await r.stop(place())).toBe(true);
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
    writeKeyFile(place().keyFile, KEY);
    for (const proxy of ['user:pw-secret@proxy:8080', 'http://user:pw-secret@proxy:8080', '//user:pw-secret@proxy:8080']) {
      const c = systemctl();
      const r = serviceRunners({
        manager: make(c), detached: detachedRunners().runners, script: '/opt/hoike-runner.mjs', node: '/usr/bin/node', cwd: join(home, 'config'), say: () => undefined, sleep,
        env: { PATH: '/usr/bin', HTTPS_PROXY: proxy, HTTP_PROXY: 'http://proxy:8080' },
      });
      await r.start(place(), INPUT);
      const unit = readFileSync(join(units(), readdirSync(units())[0]!), 'utf8');
      expect(unit, proxy).not.toContain('pw-secret');
      expect(unit).toContain('Environment="HTTP_PROXY=http://proxy:8080"');
      await r.stop(place());
    }
  });

  it('runs detached, with a plain message, where systemctl --user isn’t available', async () => {
    const { r, said, detached } = runners(make(systemctl({ unavailable: true })));
    expect(await r.start(place(), INPUT)).toEqual({ ok: true, pid: 77 });
    expect(detached.pids.size).toBe(1);
    expect(said).toHaveLength(1);
    expect(existsSync(units())).toBe(false);
    expect(r.current!(place(), INPUT)).toBe(true);
  });
});
