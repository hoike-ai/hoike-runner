import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Runner } from './process.js';
import { FULL_SPEED_AFTER_MS, ONE, REGISTER_AGAIN, launchdServices, plistOf, serviceExitOf, serviceRunner, systemdServices, toFullSpeed, unitOf, type Exec, type ServiceManager } from './service.js';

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

describe('a runner that ends under its service', () => {
  const spec = { id: ONE, argv: ['/usr/bin/node', '/opt/hoike-runner.mjs', 'start'], env: {}, cwd: '/tmp', logFile: '/tmp/l.log' };

  it('is started again a minute after any end but exit 0, by launchd and by systemd', () => {
    const plist = plistOf('ai.hoike.runner', spec);
    expect(plist).toMatch(/<key>KeepAlive<\/key>\s*<dict><key>SuccessfulExit<\/key><false\/><\/dict>/);
    expect(plist).toMatch(/<key>ThrottleInterval<\/key><integer>60<\/integer>/);
    expect(unitOf(spec)).toContain('Restart=on-failure\nRestartSec=60\n');
  });

  it('exits 0 only when asked to stop, or when its keys are refused: too old, something to fix, a crash and an update all start it again', () => {
    expect([0, 77].map(serviceExitOf)).toEqual([0, 0]);
    for (const code of [1, 75, 78]) expect(serviceExitOf(code)).toBe(code);
  });
});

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

  it('runs at an app’s full speed: with no process type, macOS slows the runner and its Chrome down whenever the computer is busy', async () => {
    const { r } = oneRunner(make(launchctl()));
    await r.start();
    expect(readFileSync(join(home, 'Library', 'LaunchAgents', plists()[0]!), 'utf8')).toContain('<key>ProcessType</key><string>Interactive</string>');
  });

  it('gives a service registered before that its full speed once, from a process of its own, and keeps the rest of its file', async () => {
    const c = launchctl();
    const asked: string[][] = [];
    const manager = launchdServices({ home, uid: 501, env: {}, exec: c.exec, sleep, detached: (cmd, args) => asked.push([cmd, ...args]) });
    const { r } = oneRunner(manager);
    await r.start();
    const file = join(home, 'Library', 'LaunchAgents', 'ai.hoike.runner.plist');
    const now = readFileSync(file, 'utf8');
    writeFileSync(file, now.replace(/ *<key>ProcessType.*\n/, ''));
    expect(manager.slowed!(ONE)).toBe(true);
    expect(manager.unslow!(ONE, r.logFile)).toBe(true);
    expect(manager.slowed!(ONE)).toBe(false);
    expect(plists()).toEqual(['ai.hoike.runner.plist']);
    expect(readFileSync(file, 'utf8')).toBe(now);
    expect(asked).toHaveLength(1);
    expect(asked[0]!.slice(-3)).toEqual(['gui/501', 'ai.hoike.runner', file]);
    expect(manager.unslow!(ONE, r.logFile)).toBe(false);
    expect(manager.unslow!('not-there', r.logFile)).toBe(false);
    expect(asked).toHaveLength(1);
  });

  /** An older release's command registers the runner with the file it knows, and that starts this release. */
  const registeredByOld = async (c: ReturnType<typeof launchctl>, onSleep: (ms: number) => void = () => undefined) => {
    const asked: string[][] = [];
    const file = join(home, 'Library', 'LaunchAgents', 'ai.hoike.runner.plist');
    const manager = launchdServices({ home, uid: 501, env: {}, exec: c.exec, sleep, detached: (cmd, args) => { asked.push([cmd, ...args]); c.loaded.clear(); } });
    const old: ServiceManager = { ...manager, install: async (spec) => { const done = await manager.install(spec); writeFileSync(file, readFileSync(file, 'utf8').replace(/ *<key>ProcessType.*\n/, '')); return done; } };
    const r = serviceRunner({
      manager: old, detached: detachedRunner().runner, script: '/opt/hoike-runner.mjs', node: '/usr/bin/node', cwd: join(home, 'config'), dir: dir(), say: () => undefined, env: { PATH: '/usr/bin' },
      sleep: async (ms) => { onSleep(ms); },
    });
    return { asked, file, manager, start: () => r.start() };
  };

  it('is still there when the command of an older release looks for it, 4 seconds after it started this one', async () => {
    let looksAt = 0;
    const t = await registeredByOld(launchctl(), (ms) => { looksAt += ms; });
    expect(await t.start()).toEqual({ ok: true, pid: 4242 });
    expect(looksAt).toBe(4000);
    expect(FULL_SPEED_AFTER_MS).toBeGreaterThanOrEqual(5 * looksAt);
    expect(t.manager.slowed!(ONE)).toBe(true); // left for the runner itself, later
    expect(t.asked).toEqual([]);
  });

  it('goes on serving, with one line in its log and its file as it was, when the file can’t be written', async () => {
    const t = await registeredByOld(launchctl());
    await t.start();
    const before = readFileSync(t.file, 'utf8');
    const said: string[] = [];
    const folder = join(home, 'Library', 'LaunchAgents');
    chmodSync(folder, 0o500);
    try {
      await toFullSpeed({ manager: t.manager, logFile: join(dir(), 'log'), say: (l) => said.push(l), wait: sleep, signal: new AbortController().signal });
    } finally { chmodSync(folder, 0o700); }
    expect(said).toEqual([expect.stringMatching(/could not be registered again at full speed \(EACCES\), so the runner goes on as it is/)]);
    expect(readFileSync(t.file, 'utf8')).toBe(before);
    expect(plists()).toHaveLength(1);
    expect(t.asked).toEqual([]);
  });

  it('says so and goes on when macOS did not stop it', async () => {
    const t = await registeredByOld(launchctl());
    await t.start();
    const said: string[] = [];
    await toFullSpeed({ manager: t.manager, logFile: join(dir(), 'log'), say: (l) => said.push(l), wait: sleep, signal: new AbortController().signal });
    expect(t.asked).toHaveLength(1);
    expect(said).toEqual([expect.stringContaining('It starts again in a few seconds'), expect.stringContaining('was not started again, so this runner goes on')]);
  });

  /** The helper itself, with a launchctl that refuses `refusals` times and a sleep that only counts. */
  /** `backAfter`: something else has registered the service once this many tries were refused. `heldFor`: the first looks that still find it. */
  const helper = (refusals: number, o: { fileGone?: boolean; backAfter?: number; heldFor?: number } = {}) => {
    const bin = mkdtempSync(join(home, 'bin-'));
    const file = join(bin, 'service.plist');
    if (o.fileGone !== true) writeFileSync(file, '');
    writeFileSync(join(bin, 'launchctl'), `#!/bin/sh\ncase "$1" in\nprint) echo x >> "${bin}/looks"; [ $(wc -l < "${bin}/looks") -gt ${String(o.heldFor ?? 0)} ] || exit 0; [ -e "${bin}/tries" ] && [ $(wc -l < "${bin}/tries") -ge ${String(o.backAfter ?? 9999)} ] && exit 0; exit 113;;\nbootstrap) echo x >> "${bin}/tries"; [ $(wc -l < "${bin}/tries") -gt ${String(refusals)} ] || { echo "Bootstrap failed: 5"; exit 5; };;\nesac\nexit 0\n`, { mode: 0o755 });
    writeFileSync(join(bin, 'sleep'), `#!/bin/sh\necho "$1" >> "${bin}/slept"\n`, { mode: 0o755 });
    const got = spawnSync('/bin/sh', ['-c', REGISTER_AGAIN, 'sh', 'gui/501', 'test.label', file], { encoding: 'utf8', env: { PATH: `${bin}:/usr/bin:/bin` } });
    const lines = (name: string): string[] => (existsSync(join(bin, name)) ? readFileSync(join(bin, name), 'utf8').trim().split('\n') : []);
    return { code: got.status, out: got.stdout.trim().split('\n'), tries: lines('tries').length, slept: lines('slept').reduce((n, s) => n + Number(s), 0) };
  };

  it('keeps trying to bring it back for ten minutes, and logs each new refusal once', () => {
    const late = helper(40);
    expect(late).toMatchObject({ code: 0, tries: 41 });
    expect(late.out).toEqual([expect.stringContaining('macOS refused, and it is tried again: Bootstrap failed: 5'), expect.stringMatching(/again: done$/)]);
    const never = helper(1000);
    expect(never).toMatchObject({ code: 1, slept: 600 });
    expect(never.out.at(-1)).toContain('given up after ten minutes. Run the runner\'s setup command again');
  });

  it('is done, and says so, once something else has registered it meanwhile', () => {
    const back = helper(1000, { heldFor: 3, backAfter: 2 });
    expect(back).toMatchObject({ code: 0, tries: 2, slept: 6 });
    expect(back.out).toEqual([expect.stringContaining('macOS refused'), expect.stringMatching(/again: it is registered already, so there is nothing left to do$/)]);
  });

  it('says that macOS never let go of it only when that is so', () => {
    const held = helper(0, { heldFor: 1000 });
    expect(held).toMatchObject({ code: 1, tries: 0, slept: 600, out: [expect.stringContaining('it was never let go of')] });
  });

  it('leaves it stopped when it was taken off the computer meanwhile', () => {
    expect(helper(0, { fileGone: true })).toMatchObject({ code: 0, tries: 0, out: [expect.stringContaining('its file is gone')] });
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
