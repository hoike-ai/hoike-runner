import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { originOf } from '../contract/parts.js';
import type { SavedCookie, SavedDatabase, SavedOrigin, SavedState } from '../core/browser-state.js';
import { turns } from '../core/turns.js';
import type { SignedInMarks } from '../session/own-session.js';
import { ownFolder, writePrivateFile } from '../setup/files.js';
import { abortableSleep } from '../steps/wait.js';
import { pidAlive, takeLockFile } from '../update/lock.js';

// Signed-in sessions kept on this computer (PW1), so a customer's runner signs in once per role and site and not on every job: the browser's cookies, local storage and IndexedDB,
// loaded into the next job's browser and checked with the recipe's own `doneWhen` before it is trusted.
//   <config>/hoike-runner/sessions/<hash of product, role, site>.json    mode 600, in a folder of mode 700, beside the secrets file
//   <config>/hoike-runner/sessions/<the same hash>.lock                  held by the one job that uses it now; it holds a process id and no secret
// It is saved after the sign-in and again after each job. Many apps hold a refresh token that works once: a job that used it was given the next one, and only that one still works. For the
// same reason one job at a time uses a session (`hold`), in this process or any other of this user's.
// A session is never sent anywhere: the runner reads it from this folder into its own browser. It holds only what belongs to the sites the role's password may be typed on: the
// app's own, and those of its sign-in that a person confirmed on this computer. It is deleted when one of the secrets its recipe names is set again or unset, when its role is no longer
// one Hoʻike says it may run, and by `hoike-runner secrets clear-sessions`.
// A session a person made themselves (`session/own-window.ts`) is kept in the same place, in the same way. It names no secret and has no recipe: only that person can make another. It says
// which environment it was made for, and is deleted once Hoʻike no longer lists it for that role and environment.
// A write that was cut off leaves `<file>.<process id>.new`, which holds a session too: every deletion here takes those along, and the files that this version can't read.

export interface SessionKey {
  /** The job's product id. */
  product: string;
  role: string;
  /** The origin of the job's base address. */
  site: string;
}

/** The session a job signs in with. Undefined: nobody signs in. */
export function sessionKeyOf(job: { signIn: { how: string; role: string }; target: { product: { id: string }; baseUrl: string } }): SessionKey | undefined {
  const site = originOf(job.target.baseUrl);
  return job.signIn.how === 'visitor' || site === undefined ? undefined : { product: job.target.product.id, role: job.signIn.role, site };
}

/** What a session a person made themselves has in place of a recipe. */
export interface OwnSessionNote {
  /** The id of the environment it was made for. */
  environment: string;
  /** What tells that it still works, in place of a recipe's `doneWhen`. */
  marks: SignedInMarks;
}

interface SessionFile {
  v: 2;
  product: string;
  role: string;
  site: string;
  /** The recipe it was signed in with: another recipe (a new site, new steps) signs in again. */
  recipe: string;
  /** The secrets that recipe names, so setting or unsetting one of them deletes it. */
  names: string[];
  savedAt: string;
  /** Only of a session a person made themselves. */
  own?: OwnSessionNote;
  state: SavedState;
}

/** What stands for the recipe of a session a person made themselves. No recipe hashes to it. */
export const OWN_SESSION = 'own_session';

export interface SavedSessions {
  readonly dir: string;
  /** Waits until no other job uses the session of `key`, and holds it until what it answers is called. A job that crashed holds nothing. Undefined: the wait was given up. */
  hold(key: SessionKey, signal: AbortSignal): Promise<(() => void) | undefined>;
  /** The saved state for `key`, kept only for `sites`; undefined when there is none, it was signed in with another recipe, or it can't be trusted. */
  read(key: SessionKey, recipe: string, sites: readonly string[]): SavedState | undefined;
  has(key: SessionKey): boolean;
  /** What tells that the session a person made for `key` works. Undefined: there is none by a person. */
  own(key: SessionKey): SignedInMarks | undefined;
  /** With `own`, the role's own session for that environment at any other address goes: nothing would open it again. */
  write(key: SessionKey, meta: { recipe: string; names: readonly string[]; own?: OwnSessionNote }, state: SavedState): void;
  drop(key: SessionKey): void;
  /** Deletes every session whose recipe names one of `names`. How many. */
  dropNaming(names: readonly string[]): number;
  /** Deletes every session of the product `product` (its id) that a recipe made and whose role is not in `roles`; every other product's are kept. How many. */
  keepRoles(product: string, roles: ReadonlySet<string>): number;
  /** Deletes every session a person made for the product `product` that is not in `listed`, but for one saved after `asOf` (ms), which `listed` can't know of. How many. */
  keepOwn(product: string, listed: ReadonlyArray<{ role: string; environment: string }>, asOf: number): number;
  /** Deletes them all. How many. */
  clear(): number;
}

/** The sessions folder, beside the secrets file `secrets set` writes: from `env` only (XDG_CONFIG_HOME, else HOME), never the process's own home. Undefined: no reuse. */
export function sessionsDirOf(env: NodeJS.ProcessEnv): string | undefined {
  const config = env['XDG_CONFIG_HOME']?.trim() || (env['HOME']?.trim() ? join(env['HOME'].trim(), '.config') : '');
  return config !== '' ? join(config, 'hoike-runner', 'sessions') : undefined;
}

export const recipeHashOf = (recipe: unknown): string => createHash('sha256').update(JSON.stringify(recipe)).digest('hex');

const nameOf = (k: SessionKey): string => createHash('sha256').update(`${k.product}\n${k.role}\n${k.site}`).digest('hex').slice(0, 40);

/** How often a session that another process holds is asked for again. */
const HELD_MS = 250;

/** A host may be sent a cookie of `domain` (dot or none): the same host, or one under a domain that has a dot in it. */
function cookieFor(domain: string, hosts: readonly string[]): boolean {
  const d = domain.toLowerCase().replace(/^\./, '');
  if (d === '') return false;
  return hosts.some((h) => h === d || (d.includes('.') && h.endsWith(`.${d}`)));
}

const hostOf = (origin: string): string | undefined => { try { return new URL(origin).hostname.toLowerCase().replace(/^\[|\]$/g, ''); } catch { return undefined; } };

const isDatabase = (d: Partial<SavedDatabase> | null): d is SavedDatabase =>
  typeof d?.name === 'string' && typeof d.version === 'number' && Array.isArray(d.keys) && Array.isArray(d.stores) && d.stores.every((s) => typeof s?.name === 'string' && Array.isArray(s.indexes) && Array.isArray(s.records));

/**
 * What of `raw` (a state the browser saved) belongs to `sites`: the cookies those sites would be sent, and the local storage and IndexedDB of those exact origins. Expired cookies
 * and anything malformed are left out.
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
    const part = c['partitionKey'] as Partial<NonNullable<SavedCookie['partitionKey']>> | undefined;
    cookies.push({
      name: c['name'], value: c['value'], domain: c['domain'],
      ...(typeof c['path'] === 'string' ? { path: c['path'] } : {}),
      ...(expires !== undefined ? { expires } : {}),
      ...(typeof c['httpOnly'] === 'boolean' ? { httpOnly: c['httpOnly'] } : {}),
      ...(typeof c['secure'] === 'boolean' ? { secure: c['secure'] } : {}),
      ...(same === 'Strict' || same === 'Lax' || same === 'None' ? { sameSite: same } : {}),
      ...(typeof part?.topLevelSite === 'string' ? { partitionKey: { topLevelSite: part.topLevelSite, hasCrossSiteAncestor: part.hasCrossSiteAncestor === true } } : {}),
    });
  }
  const origins: SavedOrigin[] = [];
  for (const o of Array.isArray(r.origins) ? (r.origins as Array<Record<string, unknown>>) : []) {
    if (typeof o['origin'] !== 'string' || !sites.includes(o['origin'])) continue;
    const localStorage = (Array.isArray(o['localStorage']) ? (o['localStorage'] as Array<Record<string, unknown>>) : [])
      .filter((i) => typeof i['name'] === 'string' && typeof i['value'] === 'string').map((i) => ({ name: i['name'] as string, value: i['value'] as string }));
    const indexedDB = (Array.isArray(o['indexedDB']) ? (o['indexedDB'] as Array<Partial<SavedDatabase> | null>) : []).filter(isDatabase);
    if (localStorage.length > 0 || indexedDB.length > 0) origins.push({ origin: o['origin'], localStorage, indexedDB });
  }
  return { cookies, origins };
}

/** The files of the folder that hold a session: a saved one, and a write that was cut off, with the id of the process that began it (`writePrivateFile`). */
const SAVED = /\.json$/;
const CUT_OFF = /\.json\.(\d+)\.new$/;

/** The sessions kept in `dir`. */
export function savedSessionsIn(dir: string): SavedSessions {
  const turn = turns();
  const fileOf = (key: SessionKey): string => join(dir, `${nameOf(key)}.json`);
  const paths = (which: RegExp): string[] => {
    let names: string[];
    try { names = readdirSync(dir); } catch { return []; }
    return names.filter((n) => which.test(n)).map((n) => join(dir, n));
  };
  const remove = (path: string): void => { rmSync(path, { force: true }); };
  /** Deletes the sessions that `gone` says, and what no job can use: a file that can't be read, and a write that was cut off. How many `gone` said. */
  const removeIf = (gone: (file: SessionFile) => boolean): number => {
    for (const path of paths(CUT_OFF)) {
      const pid = Number(CUT_OFF.exec(path)![1]);
      // A write of this process is never under way here: it is done in one go.
      if (pid === process.pid || !pidAlive(pid)) remove(path);
    }
    let n = 0;
    for (const path of paths(SAVED)) {
      const file = readSession(path);
      if (file === undefined) remove(path);
      else if (gone(file)) { remove(path); n++; }
    }
    return n;
  };
  return {
    dir,
    async hold(key, signal) {
      ownFolder(dir);
      const name = nameOf(key);
      // The file tells processes apart, not the jobs of one: those take turns here.
      const done = await turn([name], signal);
      if (done === undefined) return undefined;
      try {
        while (!signal.aborted) {
          const lock = takeLockFile(join(dir, `${name}.lock`));
          if (lock.ok) return () => { lock.release(); done(); };
          await abortableSleep(HELD_MS, signal);
        }
      } catch (err) { done(); throw err; }
      done();
      return undefined;
    },
    read(key, recipe, sites) {
      const f = readSession(fileOf(key));
      if (f === undefined || f.product !== key.product || f.role !== key.role || f.site !== key.site || f.recipe !== recipe) return undefined;
      const state = stateForSites(f.state, sites);
      return state.cookies.length > 0 || state.origins.length > 0 ? state : undefined;
    },
    has: (key) => existsSync(fileOf(key)),
    own: (key) => readSession(fileOf(key))?.own?.marks,
    write(key, meta, state) {
      const file: SessionFile = { v: 2, ...key, recipe: meta.recipe, names: [...meta.names], savedAt: new Date().toISOString(), ...(meta.own !== undefined ? { own: meta.own } : {}), state };
      ownFolder(dir);
      writePrivateFile(fileOf(key), `${JSON.stringify(file)}\n`);
      const { own } = meta;
      if (own !== undefined) removeIf((f) => f.own?.environment === own.environment && f.product === key.product && f.role === key.role && f.site !== key.site);
    },
    drop(key) { remove(fileOf(key)); },
    dropNaming: (names) => removeIf((f) => f.names.some((x) => names.includes(x))),
    keepRoles: (product, roles) => removeIf((f) => f.own === undefined && f.product === product && !roles.has(f.role)),
    keepOwn: (product, listed, asOf) => removeIf(({ own, ...f }) =>
      own !== undefined && f.product === product && Date.parse(f.savedAt) < asOf && !listed.some((l) => l.role === f.role && l.environment === own.environment)),
    clear() {
      const every = [...paths(SAVED), ...paths(CUT_OFF)];
      for (const path of every) remove(path);
      return every.length;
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
    if (f.v !== 2 || typeof f.product !== 'string' || typeof f.role !== 'string' || typeof f.site !== 'string' || typeof f.recipe !== 'string' || !Array.isArray(f.names)
      || typeof f.savedAt !== 'string' || (f.own !== undefined && (typeof f.own.environment !== 'string' || typeof f.own.marks !== 'object'))) return undefined;
    return f as SessionFile;
  } catch { return undefined; }
}
