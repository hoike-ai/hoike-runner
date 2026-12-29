import { createHash, randomBytes } from 'node:crypto';
import { lstatSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { ownFolder, writePrivateFile } from '../setup/files.js';

// Signed-in sessions kept on this computer (PW1), so a customer's runner signs in once per role and site and not on every job. Playwright's `storageState` pattern: the browser's
// cookies and local storage after a sign-in that worked, loaded into the next job's browser and checked with the recipe's own `doneWhen` before it is trusted.
//   <config>/hoike-runner/sessions/<hash of product, role, site>.json    mode 600, in a folder of mode 700, beside the secrets file
// A session is never sent anywhere: the runner reads it from this folder into its own browser. It holds only what belongs to the sites the role's password may be typed on: the
// app's own, and those of its sign-in that a person confirmed on this computer. It is deleted when one of the secrets its recipe names is set again or unset, when its role is no longer
// one Hoʻike says it may run, and by `hoike-runner secrets clear-sessions`.

export interface SessionKey {
  /** The job's product id. */
  product: string;
  role: string;
  /** The origin of the job's base address. */
  site: string;
}

export interface SavedCookie {
  name: string;
  value: string;
  domain: string;
  path?: string;
  expires?: number;
  httpOnly?: boolean;
  secure?: boolean;
  sameSite?: 'Strict' | 'Lax' | 'None';
}

/** Playwright's `storageState`, as agent-browser saves and loads it. Session storage is never kept. */
export interface SavedState {
  cookies: SavedCookie[];
  origins: Array<{ origin: string; localStorage: Array<{ name: string; value: string }>; sessionStorage: [] }>;
}

interface SessionFile {
  v: 1;
  product: string;
  role: string;
  site: string;
  /** The recipe it was signed in with: another recipe (a new site, new steps) signs in again. */
  recipe: string;
  /** The secrets that recipe names, so setting or unsetting one of them deletes it. */
  names: string[];
  savedAt: string;
  state: SavedState;
}

export interface SavedSessions {
  readonly dir: string;
  /** The saved state for `key`, kept only for `sites`; undefined when there is none, it was signed in with another recipe, or it can't be trusted. */
  read(key: SessionKey, recipe: string, sites: readonly string[]): SavedState | undefined;
  write(key: SessionKey, meta: { recipe: string; names: readonly string[] }, state: SavedState): void;
  drop(key: SessionKey): void;
  /** Deletes every session whose recipe names one of `names`. How many. */
  dropNaming(names: readonly string[]): number;
  /** Deletes every session of the product `product` (its id) whose role is not in `roles`; every other product's are kept. How many. */
  keepRoles(product: string, roles: ReadonlySet<string>): number;
  /** Deletes them all. How many. */
  clear(): number;
  /** A file of mode 600 in this folder, for the browser to read or write, deleted when `use` ends. */
  withScratch<T>(use: (path: string) => Promise<T>): Promise<T>;
}

/** The sessions folder, beside the secrets file `secrets set` writes: from `env` only (XDG_CONFIG_HOME, else HOME), never the process's own home. Undefined: no reuse. */
export function sessionsDirOf(env: NodeJS.ProcessEnv): string | undefined {
  const config = env['XDG_CONFIG_HOME']?.trim() || (env['HOME']?.trim() ? join(env['HOME'].trim(), '.config') : '');
  return config !== '' ? join(config, 'hoike-runner', 'sessions') : undefined;
}

export const recipeHashOf = (recipe: unknown): string => createHash('sha256').update(JSON.stringify(recipe)).digest('hex');

const fileName = (k: SessionKey): string => `${createHash('sha256').update(`${k.product}\n${k.role}\n${k.site}`).digest('hex').slice(0, 40)}.json`;

/** A host may be sent a cookie of `domain` (dot or none): the same host, or one under a domain that has a dot in it. */
function cookieFor(domain: string, hosts: readonly string[]): boolean {
  const d = domain.toLowerCase().replace(/^\./, '');
  if (d === '') return false;
  return hosts.some((h) => h === d || (d.includes('.') && h.endsWith(`.${d}`)));
}

const hostOf = (origin: string): string | undefined => { try { return new URL(origin).hostname.toLowerCase().replace(/^\[|\]$/g, ''); } catch { return undefined; } };

/**
 * What of `raw` (a state the browser saved) belongs to `sites`: the cookies those sites would be sent, and the local storage of those exact origins. Expired cookies, session
 * storage and anything malformed are left out.
 */
export function stateForSites(raw: unknown, sites: readonly string[], now = Date.now()): SavedState {
  const hosts = sites.map(hostOf).filter((h): h is string => h !== undefined);
  const r = (raw ?? {}) as { cookies?: unknown; origins?: unknown };
  const cookies: SavedCookie[] = [];
  for (const c of Array.isArray(r.cookies) ? (r.cookies as Array<Record<string, unknown>>) : []) {
    if (typeof c['name'] !== 'string' || typeof c['value'] !== 'string' || typeof c['domain'] !== 'string' || !cookieFor(c['domain'], hosts)) continue;
    const expires = typeof c['expires'] === 'number' ? c['expires'] : undefined;
    if (expires !== undefined && expires > 0 && expires * 1000 <= now) continue;
    const same = c['sameSite'];
    cookies.push({
      name: c['name'], value: c['value'], domain: c['domain'],
      ...(typeof c['path'] === 'string' ? { path: c['path'] } : {}),
      ...(expires !== undefined ? { expires } : {}),
      ...(typeof c['httpOnly'] === 'boolean' ? { httpOnly: c['httpOnly'] } : {}),
      ...(typeof c['secure'] === 'boolean' ? { secure: c['secure'] } : {}),
      ...(same === 'Strict' || same === 'Lax' || same === 'None' ? { sameSite: same } : {}),
    });
  }
  const origins: SavedState['origins'] = [];
  for (const o of Array.isArray(r.origins) ? (r.origins as Array<Record<string, unknown>>) : []) {
    if (typeof o['origin'] !== 'string' || !sites.includes(o['origin'])) continue;
    const items = (Array.isArray(o['localStorage']) ? (o['localStorage'] as Array<Record<string, unknown>>) : [])
      .filter((i) => typeof i['name'] === 'string' && typeof i['value'] === 'string').map((i) => ({ name: i['name'] as string, value: i['value'] as string }));
    if (items.length > 0) origins.push({ origin: o['origin'], localStorage: items, sessionStorage: [] });
  }
  return { cookies, origins };
}

/** The sessions kept in `dir`. */
export function savedSessionsIn(dir: string): SavedSessions {
  const all = (): Array<{ path: string; file: SessionFile | undefined }> => {
    let names: string[];
    try { names = readdirSync(dir); } catch { return []; }
    return names.filter((n) => n.endsWith('.json')).map((n) => ({ path: join(dir, n), file: readSession(join(dir, n)) }));
  };
  const remove = (path: string): void => { rmSync(path, { force: true }); };
  return {
    dir,
    read(key, recipe, sites) {
      const path = join(dir, fileName(key));
      const f = readSession(path);
      if (f === undefined || f.product !== key.product || f.role !== key.role || f.site !== key.site || f.recipe !== recipe) return undefined;
      const state = stateForSites(f.state, sites);
      return state.cookies.length > 0 || state.origins.length > 0 ? state : undefined;
    },
    write(key, meta, state) {
      const file: SessionFile = { v: 1, ...key, recipe: meta.recipe, names: [...meta.names], savedAt: new Date().toISOString(), state };
      ownFolder(dir);
      writePrivateFile(join(dir, fileName(key)), `${JSON.stringify(file)}\n`);
    },
    drop(key) { remove(join(dir, fileName(key))); },
    dropNaming(names) {
      let n = 0;
      // A file that can't be read can't say what it names: it goes too.
      for (const s of all()) if (s.file === undefined || s.file.names.some((x) => names.includes(x))) { remove(s.path); n++; }
      return n;
    },
    keepRoles(product, roles) {
      let n = 0;
      for (const s of all()) if (s.file !== undefined && s.file.product === product && !roles.has(s.file.role)) { remove(s.path); n++; }
      return n;
    },
    clear() {
      let n = 0;
      for (const s of all()) { remove(s.path); n++; }
      return n;
    },
    async withScratch(use) {
      ownFolder(dir);
      const path = join(dir, `.${randomBytes(8).toString('hex')}.state`);
      writePrivateFile(path, '{}');
      try { return await use(path); } finally { remove(path); }
    },
  };
}

/** The sessions of this computer, or undefined when there is nowhere to keep them. */
export function savedSessionsOf(env: NodeJS.ProcessEnv): SavedSessions | undefined {
  const dir = sessionsDirOf(env);
  return dir === undefined ? undefined : savedSessionsIn(dir);
}

/** A session file this user alone can read, well formed; else undefined. */
function readSession(path: string): SessionFile | undefined {
  try {
    const st = lstatSync(path);
    if (!st.isFile() || (typeof process.getuid === 'function' && (st.uid !== process.getuid() || (st.mode & 0o077) !== 0))) return undefined;
    const f = JSON.parse(readFileSync(path, 'utf8')) as Partial<SessionFile>;
    if (f.v !== 1 || typeof f.product !== 'string' || typeof f.role !== 'string' || typeof f.site !== 'string' || typeof f.recipe !== 'string' || !Array.isArray(f.names)) return undefined;
    return f as SessionFile;
  } catch { return undefined; }
}
