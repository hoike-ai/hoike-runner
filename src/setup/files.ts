import { chmodSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

// What `hoike-runner setup` keeps on this computer, in the user's config folder (never in the project): one runner key per product, what setup learned about the product, the
// running runner's pidfile, and its log.
//
//   <config>/hoike-runner/keys/<place>.key        the runner key, mode 0600, in a folder of mode 0700
//   <config>/hoike-runner/products/<place>.json   Hoʻike's address, the product, the app's address, the folder setup ran in
//   <config>/hoike-runner/run/<place>.pid         the detached runner's process id
//   <config>/hoike-runner/logs/<place>.log        what it said

export interface Place {
  /** `<host>--<product>`, safe as a file name. */
  name: string;
  keyFile: string;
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
}

export const configDirOf = (env: NodeJS.ProcessEnv, home = homedir()): string => join(env['XDG_CONFIG_HOME']?.trim() || join(home, '.config'), 'hoike-runner');

const safe = (s: string): string => s.toLowerCase().replace(/[^a-z0-9.-]+/g, '_');

export function placeOf(dir: string, hoike: URL, product: string): Place {
  const name = `${safe(hoike.host)}--${safe(product)}`;
  return {
    name,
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
    writeFileSync(fresh, text, { mode: 0o600, flag: 'wx' });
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

export function writeProduct(place: Place, record: ProductRecord): void {
  ownFolder(join(place.productFile, '..'));
  writeFileSync(place.productFile, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 });
}

export function readProduct(file: string): ProductRecord | undefined {
  try {
    const r = JSON.parse(readFileSync(file, 'utf8')) as Partial<ProductRecord>;
    if (typeof r.hoike !== 'string' || typeof r.product !== 'string' || typeof r.folder !== 'string') return undefined;
    return { hoike: r.hoike, product: r.product, ...(typeof r.productId === 'string' && r.productId !== '' ? { productId: r.productId } : {}), productName: typeof r.productName === 'string' ? r.productName : r.product, folder: r.folder, ...(typeof r.app === 'string' ? { app: r.app } : {}) };
  } catch {
    return undefined;
  }
}

/** Every product setup has signed this computer in for, with where its files are. */
export function allProducts(dir: string): Array<{ place: Place; record: ProductRecord }> {
  let names: string[];
  try {
    names = readdirSync(join(dir, 'products')).filter((n) => n.endsWith('.json'));
  } catch {
    return [];
  }
  const out: Array<{ place: Place; record: ProductRecord }> = [];
  for (const n of names.sort()) {
    const record = readProduct(join(dir, 'products', n));
    if (record === undefined) continue;
    let hoike: URL;
    try { hoike = new URL(record.hoike); } catch { continue; }
    out.push({ place: placeOf(dir, hoike, record.product), record });
  }
  return out;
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

export function setAgentProduct(dir: string, hoike: URL, folder: string, product: string): void {
  let all: Record<string, unknown> = {};
  try { all = JSON.parse(readFileSync(join(dir, 'agents.json'), 'utf8')) as Record<string, unknown>; } catch { /* none yet */ }
  ownFolder(dir);
  writePrivateFile(join(dir, 'agents.json'), `${JSON.stringify({ ...all, [`${hoike.origin} ${folder}`]: product }, null, 2)}\n`);
}
