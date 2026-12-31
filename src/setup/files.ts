import { chmodSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { LockBusy, waitForLock, withLockSync } from '../update/lock.js';

// What `hoike-runner setup` keeps on this computer, in the user's config folder (never in the project). One runner serves every product set up here, each with its own key:
//
//   <config>/hoike-runner/runner.json             the runner's one config: each product it serves (Hoʻike's address, the product, the app's address, the folder setup ran in), and
//                                                 whether it updates itself. Mode 0600.
//   <config>/hoike-runner/keys/<place>.key        each product's runner key, mode 0600, in a folder of mode 0700
//   <config>/hoike-runner/run/runner.pid          the detached runner's process id, where no service could be registered
//   <config>/hoike-runner/run/claims.json         when the runner last asked each product's Hoʻike for work
//   <config>/hoike-runner/logs/runner.log         what it said, each line about one product starting with that product's key
//
// Before one runner served them all, each product had its own runner: products/<place>.json, run/<place>.pid and logs/<place>.log. `foldOldProducts` moves those records into
// runner.json; the keys were always where they are now.

export interface Place {
  /** `<host>--<product>`, safe as a file name. */
  name: string;
  /** The config folder it is in. */
  dir: string;
  keyFile: string;
  /** Where a product's record was kept before runner.json, its runner's pidfile, and its log. Read only to move them. */
  productFile: string;
  pidFile: string;
  logFile: string;
}

export interface ProductRecord {
  hoike: string;
  product: string;
  /** The product's id, as jobs name it. Absent in a record written before it was kept, until setup signs in for the product again. */
  productId?: string;
  productName: string;
  /** Absent when the app is on a public address: Hoʻike opens it itself, and this computer runs nothing. */
  app?: string;
  folder: string;
  /** True: the runner doesn't serve it now (`hoike-runner stop --product`). Setup for it again serves it again. */
  paused?: boolean;
  /** Only in a product file from before runner.json: false was `setup --no-auto-update`. Carried over to the runner's setting when it is moved. */
  autoUpdate?: boolean;
}

export const configDirOf = (env: NodeJS.ProcessEnv, home = homedir()): string => join(env['XDG_CONFIG_HOME']?.trim() || join(home, '.config'), 'hoike-runner');

const safe = (s: string): string => s.toLowerCase().replace(/[^a-z0-9.-]+/g, '_');

export function placeOf(dir: string, hoike: URL, product: string): Place {
  const name = `${safe(hoike.host)}--${safe(product)}`;
  return placeNamed(dir, name);
}

/** The files of a place, by its name. */
export function placeNamed(dir: string, name: string): Place {
  return {
    name,
    dir,
    keyFile: join(dir, 'keys', `${name}.key`),
    productFile: join(dir, 'products', `${name}.json`),
    pidFile: join(dir, 'run', `${name}.pid`),
    logFile: join(dir, 'logs', `${name}.log`),
  };
}

/** Makes the folder, readable by this user only. */
export function ownFolder(path: string): void {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  chmodSync(path, 0o700);
}

/** Writes the key so that only this user can read it. */
export function writeKeyFile(file: string, key: string): void {
  ownFolder(join(file, '..'));
  writePrivateFile(file, `${key}\n`);
}

/** Written whole to a new file of mode 600, then moved into place: there is never a moment when it is readable by others, or half written. The folder must exist. */
export function writePrivateFile(file: string, text: string): void {
  const fresh = `${file}.${String(process.pid)}.new`;
  rmSync(fresh, { force: true });
  try {
    // `flush`: on the disk before it takes the old one's place, so a computer that goes down leaves one of the two, whole.
    writeFileSync(fresh, text, { mode: 0o600, flag: 'wx', flush: true });
    chmodSync(fresh, 0o600);
    renameSync(fresh, file);
  } finally {
    rmSync(fresh, { force: true });
  }
}

export type KeyRead = { ok: true; key: string } | { ok: false; missing: true } | { ok: false; missing: false; problem: string };

/** The stored key, if it can still be trusted: a plain file of this user's that nobody else can read or change, holding a runner key. */
export function readKeyFile(file: string): KeyRead {
  let st;
  try {
    st = lstatSync(file);
  } catch {
    return { ok: false, missing: true };
  }
  if (!st.isFile()) return { ok: false, missing: false, problem: `${file} is not a plain file.` };
  if (typeof process.getuid === 'function' && st.uid !== process.getuid()) return { ok: false, missing: false, problem: `${file} belongs to another user.` };
  if ((st.mode & 0o077) !== 0) {
    return { ok: false, missing: false, problem: `${file} could be read or changed by other users (mode ${(st.mode & 0o777).toString(8)}, not 600).` };
  }
  let key: string;
  try {
    key = readFileSync(file, 'utf8').trim();
  } catch {
    return { ok: false, missing: false, problem: `${file} can’t be read.` };
  }
  if (!/^hoike_rnk_[A-Za-z0-9_-]{10,}$/.test(key)) return { ok: false, missing: false, problem: `${file} doesn’t hold a runner key.` };
  return { ok: true, key };
}

// ---- the runner's one config

export interface RunnerConfig {
  /** False: the runner doesn't install a new release by itself, and says when one is available (`setup --no-auto-update`). Absent: it does. */
  autoUpdate?: boolean;
  products: Array<{ place: string; record: ProductRecord }>;
}

export const configFileOf = (dir: string): string => join(dir, 'runner.json');
export const runnerLogOf = (dir: string): string => join(dir, 'logs', 'runner.log');
export const runnerPidOf = (dir: string): string => join(dir, 'run', 'runner.pid');
const claimsFileOf = (dir: string): string => join(dir, 'run', 'claims.json');
const PLACE = /^[a-z0-9._-]+--[a-z0-9._-]+$/;

/** A product record, from runner.json or a product file from before it. */
function recordOf(r: Partial<ProductRecord>): ProductRecord | undefined {
  if (typeof r.hoike !== 'string' || typeof r.product !== 'string' || typeof r.folder !== 'string') return undefined;
  return {
    hoike: r.hoike, product: r.product, ...(typeof r.productId === 'string' && r.productId !== '' ? { productId: r.productId } : {}),
    productName: typeof r.productName === 'string' ? r.productName : r.product, folder: r.folder, ...(typeof r.app === 'string' ? { app: r.app } : {}),
    ...(r.paused === true ? { paused: true } : {}), ...(r.autoUpdate === false ? { autoUpdate: false } : {}),
  };
}

/** runner.json, or undefined when there is none yet (a computer set up before it, or not at all). */
export function readConfig(dir: string): RunnerConfig | undefined {
  let j: { autoUpdate?: unknown; products?: unknown };
  try { j = JSON.parse(readFileSync(configFileOf(dir), 'utf8')) as typeof j; } catch { return undefined; }
  const products: RunnerConfig['products'] = [];
  for (const p of Array.isArray(j.products) ? j.products as Array<{ place?: unknown; record?: unknown }> : []) {
    const record = typeof p.record === 'object' && p.record !== null ? recordOf(p.record as Partial<ProductRecord>) : undefined;
    if (typeof p.place === 'string' && PLACE.test(p.place) && record !== undefined) products.push({ place: p.place, record });
  }
  return { ...(typeof j.autoUpdate === 'boolean' ? { autoUpdate: j.autoUpdate } : {}), products };
}

/** Written whole, mode 600, and moved into place. */
export function writeConfig(dir: string, config: RunnerConfig): void {
  ownFolder(dir);
  const products = [...config.products].sort((a, b) => a.place.localeCompare(b.place)).map(({ place, record }) => {
    const { autoUpdate: _old, ...kept } = record;
    return { place, record: kept };
  });
  writePrivateFile(configFileOf(dir), `${JSON.stringify({ ...(config.autoUpdate !== undefined ? { autoUpdate: config.autoUpdate } : {}), products }, null, 2)}\n`);
}

/** A product file from before runner.json. */
export function readProduct(file: string): ProductRecord | undefined {
  try {
    return recordOf(JSON.parse(readFileSync(file, 'utf8')) as Partial<ProductRecord>);
  } catch {
    return undefined;
  }
}

/** The product files from before runner.json, by place. */
export function oldProducts(dir: string): Array<{ place: Place; record: ProductRecord }> {
  let names: string[];
  try { names = readdirSync(join(dir, 'products')).filter((n) => n.endsWith('.json')); } catch { return []; }
  return names.sort().flatMap((n) => {
    const record = readProduct(join(dir, 'products', n));
    const name = n.slice(0, -'.json'.length);
    return record !== undefined && PLACE.test(name) ? [{ place: placeNamed(dir, name), record }] : [];
  });
}

/**
 * Moves the product files from before runner.json into it: what is in runner.json already is kept, and `--no-auto-update` given for any product becomes the runner's (they
 * all ran one copy). runner.json is written before any product file is deleted, and no key is touched: each stays in its file. Answers the places moved.
 */
export function foldOldProducts(dir: string): string[] {
  if (oldProducts(dir).length === 0) return [];
  return withLockSync(dir, () => foldLocked(dir));
}

/**
 * The same, for the runner as it starts: the lock is waited for, at most `ms`, without stopping anything else (a SIGTERM aborts `signal`, and it gives up). Throws `LockBusy`
 * when it stays held.
 */
export async function foldOldProductsWaiting(dir: string, ms: number, sleep: (ms: number) => Promise<void>, signal?: AbortSignal): Promise<string[]> {
  if (oldProducts(dir).length === 0) return [];
  const lock = await waitForLock(dir, ms, sleep, {}, signal);
  if (!lock.ok) throw new LockBusy(lock.holder);
  try { return foldLocked(dir); } finally { lock.release(); }
}

function foldLocked(dir: string): string[] {
  const old = oldProducts(dir);
  if (old.length === 0) return [];
  const config = readConfig(dir) ?? { products: [] };
  const moved: string[] = [];
  for (const { place, record } of old) {
    if (!config.products.some((p) => p.place === place.name)) { config.products.push({ place: place.name, record }); moved.push(place.name); }
  }
  if (config.autoUpdate === undefined && old.some((o) => o.record.autoUpdate === false)) config.autoUpdate = false;
  writeConfig(dir, config);
  for (const { place } of old) rmSync(place.productFile, { force: true });
  try { if (readdirSync(join(dir, 'products')).length === 0) rmSync(join(dir, 'products'), { recursive: true, force: true }); } catch { /* gone */ }
  return moved;
}

/** The product a place is for, as the runner serves it. */
export function productOf(place: Place): ProductRecord | undefined {
  return allProducts(place.dir).find((p) => p.place.name === place.name)?.record;
}

/**
 * Reads runner.json, changes it and writes it back, holding the computer's lock (`update/lock.ts`): two of these at once (two setups, setup beside `stop --product`) would
 * otherwise each write what it read, and the change of one would be lost. Anything from before runner.json is folded in first.
 */
export function changeConfig<T>(dir: string, change: (config: RunnerConfig) => { config?: RunnerConfig; out: T }): T {
  return withLockSync(dir, () => {
    foldLocked(dir);
    const { config, out } = change(readConfig(dir) ?? { products: [] });
    if (config !== undefined) writeConfig(dir, config);
    return out;
  });
}

/** Adds the product to the runner's config, or changes it there. */
export function writeProduct(place: Place, record: ProductRecord): void {
  changeConfig(place.dir, (config) => ({ config: { ...config, products: [...config.products.filter((p) => p.place !== place.name), { place: place.name, record }] }, out: undefined }));
}

/** Takes the product out of the runner's config. False when it wasn't there. */
export function removeProduct(place: Place): boolean {
  return changeConfig(place.dir, (config) => (config.products.some((p) => p.place === place.name)
    ? { config: { ...config, products: config.products.filter((p) => p.place !== place.name) }, out: true }
    : { out: false }));
}

/** Every product setup has signed this computer in for, with where its files are: runner.json's, and any product file not moved into it yet. */
export function allProducts(dir: string): Array<{ place: Place; record: ProductRecord }> {
  const config = readConfig(dir);
  const out = (config?.products ?? []).map(({ place, record }) => ({ place: placeNamed(dir, place), record }));
  for (const o of oldProducts(dir)) if (!out.some((p) => p.place.name === o.place.name)) out.push(o);
  return out.sort((a, b) => a.place.name.localeCompare(b.place.name));
}

/** Whether the runner installs new releases by itself: the config's setting, or for a computer set up before it, off when any product file said so. */
export function autoUpdateOn(dir: string): boolean {
  const set = readConfig(dir)?.autoUpdate;
  if (set !== undefined) return set;
  return !oldProducts(dir).some((o) => o.record.autoUpdate === false);
}

export function setAutoUpdate(dir: string, on: boolean): void {
  changeConfig(dir, (config) => ({ config: { ...config, autoUpdate: on }, out: undefined }));
}

// ---- when the runner last asked each product's Hoʻike for work

export function readClaims(dir: string): Record<string, string> {
  try {
    const j = JSON.parse(readFileSync(claimsFileOf(dir), 'utf8')) as Record<string, unknown>;
    return Object.fromEntries(Object.entries(j).filter((e): e is [string, string] => PLACE.test(e[0]) && typeof e[1] === 'string'));
  } catch {
    return {};
  }
}

export function noteClaim(dir: string, place: string, at: Date): void {
  ownFolder(join(dir, 'run'));
  writePrivateFile(claimsFileOf(dir), `${JSON.stringify({ ...readClaims(dir), [place]: at.toISOString() }, null, 2)}\n`);
}

/**
 * Which product the access token setup gave Claude Code is for, by Hoʻike and folder (Claude Code keeps one Hoʻike entry for each folder):
 * `<config>/hoike-runner/agents.json`. The token itself is in Claude Code's settings only.
 */
export function agentProductOf(dir: string, hoike: URL, folder: string): string | undefined {
  try {
    const all = JSON.parse(readFileSync(join(dir, 'agents.json'), 'utf8')) as Record<string, unknown>;
    const p = all[`${hoike.origin} ${folder}`];
    return typeof p === 'string' ? p : undefined;
  } catch {
    return undefined;
  }
}

/** Read, changed and written holding the computer's lock: two setups at once each keep the other's entry. */
export function setAgentProduct(dir: string, hoike: URL, folder: string, product: string): void {
  ownFolder(dir);
  withLockSync(dir, () => {
    let all: Record<string, unknown> = {};
    try { all = JSON.parse(readFileSync(join(dir, 'agents.json'), 'utf8')) as Record<string, unknown>; } catch { /* none yet */ }
    writePrivateFile(join(dir, 'agents.json'), `${JSON.stringify({ ...all, [`${hoike.origin} ${folder}`]: product }, null, 2)}\n`);
  });
}
