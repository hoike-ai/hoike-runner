import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { allProducts, configFileOf, placeOf, readConfig, writeKeyFile } from './files.js';
import { moveToOneRunner, oldRunnersOf } from './migrate.js';
import type { Runner } from './process.js';
import { launchdServices, LABEL, serviceRunner, systemdServices, type Exec } from './service.js';

// One runner per computer, whatever products it serves: one service, and a computer set up with one runner per product moved to it without losing a key.
// launchctl and systemctl are stand-ins; HOME is a temporary folder.

const keyNo = (n: number): string => `hoike_rnk_${'madeUp'}${String(n)}Key0123456789`; // built here so no key-shaped text is in the file
const sleep = async (): Promise<void> => undefined;

let home: string;
let dir: string;
beforeEach(() => { home = mkdtempSync(join(tmpdir(), 'one-runner-')); dir = join(home, '.config', 'hoike-runner'); });
afterEach(() => { rmSync(home, { recursive: true, force: true }); });

/** launchctl: what is loaded, by label, and every call in order. */
function launchctl() {
  const loaded = new Set<string>();
  const calls: string[][] = [];
  const exec: Exec = (_cmd, args) => {
    calls.push(args);
    const [verb, target, file] = args;
    if (verb === 'print') {
      if (!target!.slice(4).includes('/')) return { code: 0, out: '' };
      return loaded.has(target!.split('/').at(-1)!) ? { code: 0, out: '\tpid = 4242\n' } : { code: 113, out: '' };
    }
    if (verb === 'bootstrap') loaded.add(file!.split('/').at(-1)!.replace(/\.plist$/, ''));
    if (verb === 'bootout') loaded.delete(target!.split('/').at(-1)!);
    return { code: 0, out: '' };
  };
  return { exec, loaded, calls, manager: launchdServices({ home, env: {}, exec, sleep, uid: 501 }) };
}

const agents = (): string => join(home, 'Library', 'LaunchAgents');
const plists = (): string[] => { try { return readdirSync(agents()).sort(); } catch { return []; } };

/** What setup made for one product before one runner served them all. */
function oldProduct(product: string, key: string, l?: ReturnType<typeof launchctl>, over: Record<string, unknown> = {}) {
  const place = placeOf(dir, new URL('https://hoike.example.com'), product);
  writeKeyFile(place.keyFile, key);
  mkdirSync(join(dir, 'products'), { recursive: true });
  writeFileSync(place.productFile, JSON.stringify({ hoike: 'https://hoike.example.com', product, productName: product.toUpperCase(), app: `http://localhost:${product === 'shop' ? 3000 : 4000}`, folder: `/p/${product}`, ...over }));
  if (l !== undefined) {
    mkdirSync(agents(), { recursive: true });
    writeFileSync(join(agents(), `${LABEL}.${place.name}.plist`), '<plist/>');
    l.loaded.add(`${LABEL}.${place.name}`);
  }
  return place;
}

const detached = (): Runner & { starts: number } => {
  const r = { starts: 0, logFile: join(dir, 'logs', 'runner.log'), running: () => undefined, start: async () => { r.starts++; return { ok: true as const, pid: 9 }; }, stop: async () => false };
  return r;
};

describe('the one runner, as a service', () => {
  it('is ai.hoike.runner on macOS: it runs start with no product, and names no key or key file', async () => {
    const l = launchctl();
    const r = serviceRunner({ manager: l.manager, detached: detached(), script: '/opt/hoike-runner.mjs', node: '/usr/bin/node', env: { PATH: '/usr/bin', HOIKE_RUNNER_KEY: keyNo(1) }, cwd: dir, dir, say: () => undefined, sleep });
    expect(await r.start()).toEqual({ ok: true, pid: 4242 });
    expect(plists()).toEqual([`${LABEL}.plist`]);
    const plist = readFileSync(join(agents(), `${LABEL}.plist`), 'utf8');
    expect(plist).toContain('<array><string>/usr/bin/node</string><string>/opt/hoike-runner.mjs</string><string>start</string></array>');
    expect(plist).not.toContain('hoike_rnk_');
    expect(plist).not.toContain('HOIKE_RUNNER_KEY');
    expect(plist).toContain(join(dir, 'logs', 'runner.log'));
    // Started again (a product added): the same one, never a second.
    expect(await r.start()).toMatchObject({ ok: true });
    expect(plists()).toEqual([`${LABEL}.plist`]);
    expect(r.registered?.()).toBe(true);
  });

  it('is hoike-runner.service on Linux', async () => {
    const units = join(home, '.config', 'systemd', 'user');
    const calls: string[][] = [];
    const exec: Exec = (_cmd, args) => { calls.push(args.slice(1)); return args[1] === 'show' ? { code: 0, out: '555\n' } : { code: 0, out: '' }; };
    const manager = systemdServices({ home, env: {}, exec, sleep });
    const r = serviceRunner({ manager, detached: detached(), script: '/opt/hoike-runner.mjs', node: '/usr/bin/node', env: {}, cwd: dir, dir, say: () => undefined, sleep });
    expect(await r.start()).toEqual({ ok: true, pid: 555 });
    expect(readdirSync(units)).toEqual(['hoike-runner.service']);
    expect(readFileSync(join(units, 'hoike-runner.service'), 'utf8')).toContain('ExecStart="/usr/bin/node" "/opt/hoike-runner.mjs" "start"\n');
    expect(calls).toContainEqual(['restart', 'hoike-runner.service']);
  });
});

describe('a computer with one runner per product, moved to one runner', () => {
  it('folds both products into the one config, keeps both keys, starts the one runner, then takes the old services away', async () => {
    const l = launchctl();
    const shop = oldProduct('shop', keyNo(1), l);
    const blog = oldProduct('blog', keyNo(2), l, { autoUpdate: false });
    const order: string[] = [];
    const said: string[] = [];
    expect(oldRunnersOf({ dir, manager: l.manager })).toBe(true);
    const out = await moveToOneRunner({
      dir, manager: l.manager, say: (s) => said.push(s), stop: async () => false,
      start: async () => { order.push(`start, with old services ${String(l.loaded.size)}`); return { ok: true, pid: 7 }; },
    });
    expect(out).toEqual({ moved: true, started: { ok: true, pid: 7 } });
    // Started while the old ones were still there; they went after.
    expect(order).toEqual(['start, with old services 2']);
    expect(l.loaded.size).toBe(0);
    expect(plists()).toEqual([]);
    // Every key is where it was, as it was.
    expect(readFileSync(shop.keyFile, 'utf8').trim()).toBe(keyNo(1));
    expect(readFileSync(blog.keyFile, 'utf8').trim()).toBe(keyNo(2));
    expect(statSync(shop.keyFile).mode & 0o777).toBe(0o600);
    const config = readConfig(dir)!;
    expect(config.products.map((p) => [p.place, p.record.app])).toEqual([[blog.name, 'http://localhost:4000'], [shop.name, 'http://localhost:3000']]);
    // --no-auto-update given for one product kept the shared copy off: it is the runner's now.
    expect(config.autoUpdate).toBe(false);
    expect(statSync(configFileOf(dir)).mode & 0o777).toBe(0o600);
    expect(existsSync(join(dir, 'products'))).toBe(false);
    expect(said.join('\n')).toContain('One runner now serves every product on this computer');
    expect(said.join('\n')).not.toContain('hoike_rnk_');
    // Again: nothing to do.
    expect(oldRunnersOf({ dir, manager: l.manager })).toBe(false);
    expect(await moveToOneRunner({ dir, manager: l.manager, say: () => undefined, stop: async () => false, start: async () => { throw new Error('not again'); } })).toEqual({ moved: false });
  });

  it('when the one runner doesn’t start, leaves the old services running, and loses nothing', async () => {
    const l = launchctl();
    const shop = oldProduct('shop', keyNo(1), l);
    const out = await moveToOneRunner({ dir, manager: l.manager, say: () => undefined, stop: async () => false, start: async () => ({ ok: false, said: 'No Chrome' }) });
    expect(out.started).toEqual({ ok: false, said: 'No Chrome' });
    expect(l.loaded.size).toBe(1);
    expect(readFileSync(shop.keyFile, 'utf8').trim()).toBe(keyNo(1));
    expect(allProducts(dir).map((p) => p.place.name)).toEqual([shop.name]);
  });

  it('done by an old service’s own process, takes that one last, its file first, and doesn’t wait for its own stop: the process ends at once', async () => {
    const l = launchctl();
    const shop = oldProduct('shop', keyNo(1), l);
    const blog = oldProduct('blog', keyNo(2), l);
    const detached: string[][] = [];
    const manager = launchdServices({ home, env: {}, exec: l.exec, sleep, uid: 501, detached: (cmd, args) => { detached.push([cmd, ...args]); } });
    await moveToOneRunner({ dir, manager, say: () => undefined, stop: async () => false, start: async () => ({ ok: true, pid: 7 }), last: shop.name });
    // The others are stopped and waited for; its own is asked to stop by a process of its own, which this one doesn't wait for.
    expect(l.calls.filter((c) => c[0] === 'bootout').map((c) => c[1]!.split('/').at(-1))).toEqual([`${LABEL}.${blog.name}`]);
    expect(detached).toEqual([['launchctl', 'bootout', `gui/501/${LABEL}.${shop.name}`]]);
    expect(plists()).toEqual([]);
  });

  it('on Linux, its own unit is stopped without waiting for the stop', async () => {
    const calls: string[][] = [];
    const exec: Exec = (_c, args) => { calls.push(args); return { code: 0, out: '' }; };
    const manager = systemdServices({ home, env: {}, exec, sleep });
    const unit = join(home, '.config', 'systemd', 'user', 'hoike-runner-x--shop.service');
    mkdirSync(dirname(unit), { recursive: true });
    writeFileSync(unit, '[Service]\n');
    expect(await manager.uninstall('x--shop', { fileFirst: true, self: true })).toBe(true);
    expect(calls).toContainEqual(['--user', 'stop', '--no-block', 'hoike-runner-x--shop.service']);
    expect(existsSync(unit)).toBe(false);
  });

  it('stops an old runner started without a service', async () => {
    oldProduct('shop', keyNo(1));
    mkdirSync(join(dir, 'run'), { recursive: true });
    writeFileSync(join(dir, 'run', 'hoike.example.com--shop.pid'), '12345\n');
    const stopped: string[] = [];
    await moveToOneRunner({ dir, manager: undefined, say: () => undefined, stop: async (f) => { stopped.push(f); return true; }, start: async () => ({ ok: true, pid: 7 }) });
    expect(stopped).toEqual([join(dir, 'run', 'hoike.example.com--shop.pid')]);
  });
});
