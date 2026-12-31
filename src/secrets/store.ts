import { lstatSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { idSchema, originOf, originSchema } from '../contract/parts.js';
import { MIN_SECRET_LENGTH } from '../contract/safety.js';
import type { AcceptedSites } from '../contract/sign-in.js';
import { STORE_KINDS, STORE_NAMES, SecureStoreError, storeOf, type StoreKind } from './secure-store.js';

// Named secrets. The person who runs a runner gives it test passwords by name, in a mounted file or in environment variables. Everything
// else (jobs, steps, journeys, logs, results) says `{{secret.name}}`. Nothing here ever puts a value in a message, not even in "this file is not valid".
//   HOIKE_SECRETS_FILE=/run/secrets/hoike.json   {"owner_email": "owner@books.test", "owner_password": {"value": "…", "origins": ["https://staging.books.test"]}}
//   HOIKE_SECRET_OWNER_PASSWORD=…                the secret owner_password
//   HOIKE_SECRETS_SITES=https://staging.books.test https://login.example-idp.test    the only sites the secrets given as variables are typed on
// A value is typed only on its `origins`, and in a job on a Local or Test environment on the sites Hoʻike accepts for it (`acceptedFor`). Anywhere else a person confirms the site first:
// hoike-runner secrets confirm.
// With no HOIKE_SECRETS_FILE, the file `hoike-runner secrets set` writes is read, when there is one: <config>/hoike-runner/secrets.json.
// Where the computer has a secure store, `secrets set` keeps the value there and the file says only where (PW1, `secure-store.ts`):
//                                                {"admin_password": {"store": "keychain", "origins": ["https://login.example-idp.test"]}}
// `secrets set` also records which products' jobs may use it (their ids, from this computer's setup): {"admin_password": {"store": "keychain", "products": ["…"]}}.
// One with no `products` (set before they were recorded, or by hand) is for every product this computer runs jobs for.
// A test account may have another password in another environment: `secrets set admin_password --environment Staging` keeps a second value, under the name and the environment's id:
//                                                {"admin_password": "…", "admin_password@env_1": {"value": "…"}}
// A job on that environment enters it; every other job enters the one with no environment.
// The values of a test account that a journey is making wait beside those the role signs in with, under the account's id too (`made-accounts.ts`), until it has signed in:
//                                                {"admin_password@env_1~acc_1": {"value": "…", "account": "acc_1"}}

export interface NamedSecret {
  value: string;
  /** The only sites it is typed on or sent to: the ones a person confirmed on this computer (`hoike-runner secrets set` and `confirm`). Absent: none yet, so it is typed nowhere. */
  origins?: readonly string[];
  /** From a runner before sites were confirmed all together: sites allowed one by one, besides "the app's own", which nobody was shown. Not enough to type it; `confirm` starts from them. */
  sites?: readonly string[];
  /**
   * The products (by id) whose jobs may use it, recorded by `hoike-runner secrets set` from this computer's setup. A job for any other product finds no secret of this name.
   * Absent: every product this computer runs jobs for.
   */
  products?: readonly string[];
  /** The test account a journey made that it is a value of (its making's id). Absent: a person gave it. */
  account?: string;
}

export interface SecretStore {
  names(): string[];
  get(name: string): NamedSecret | undefined;
  /** Every value by its name, for taking them out of text. */
  values(): Readonly<Record<string, string>>;
}

/** The secrets could not be read. The message holds names and paths only. */
export class SecretsError extends Error {
  constructor(message: string) { super(message); this.name = 'SecretsError'; }
}

export const SECRET_NAME = /^[a-z][a-z0-9_]{0,59}$/;
/** What a value is kept under: its name, for one environment's value the environment's id too, and for one that is pending the id of its account. */
const ENTRY = /^([a-z][a-z0-9_]{0,59})(?:@([A-Za-z0-9][A-Za-z0-9_.:-]{0,199})(?:~([A-Za-z0-9][A-Za-z0-9_.:-]{0,199}))?)?$/;
export const entryOf = (name: string, environment?: string): string => (environment === undefined ? name : `${name}@${environment}`);
export const pendingEntryOf = (name: string, environment: string, account: string): string => `${entryOf(name, environment)}~${account}`;
export const nameOfEntry = (entry: string): { name: string; environment?: string; pending?: string } => {
  const [, name = entry, environment, pending] = ENTRY.exec(entry) ?? [];
  return { name, ...(environment !== undefined ? { environment } : {}), ...(pending !== undefined ? { pending } : {}) };
};
export const ENV_PREFIX = 'HOIKE_SECRET_';
export const ENV_SITES = 'HOIKE_SECRETS_SITES';

/** A secret whose value the computer's secure store keeps: the file holds where, and the sites. */
export interface StoredSecret {
  store: StoreKind;
  /** What the store keeps it under, when that isn't the entry's own name: a value that was pending stays where it was put. */
  at?: string;
  account?: string;
  origins?: readonly string[];
  sites?: readonly string[];
  products?: readonly string[];
}
/** One name of the secrets file: a value, a value with its sites, or where the value is kept. */
export type FileEntry = string | NamedSecret | StoredSecret;
export const isStored = (e: FileEntry | undefined): e is StoredSecret => typeof e === 'object' && 'store' in e;

/** One name may be typed for many roles, in many environments: far more than any set of them has, and a bound all the same. */
const MAX_SITES = 5000;
const sitesSchema = {
  origins: z.array(originSchema).min(1).max(MAX_SITES).optional(), sites: z.array(originSchema).min(1).max(MAX_SITES).optional(),
  products: z.array(z.string().min(1).max(200)).min(1).max(50).optional(),
  account: idSchema.optional(),
};
const fileSchema = z.record(z.union([
  z.string(),
  z.object({ value: z.string(), ...sitesSchema }).strict(),
  z.object({ store: z.enum(STORE_KINDS), at: z.string().regex(ENTRY).optional(), ...sitesSchema }).strict(),
]));

export function secretStoreOf(secrets: Readonly<Record<string, string | NamedSecret>>): SecretStore {
  const all = new Map<string, NamedSecret>();
  for (const [name, s] of Object.entries(secrets)) {
    const secret = typeof s === 'string' ? { value: s } : s;
    if (!ENTRY.test(name)) throw new SecretsError(`"${name.slice(0, 60)}" is not a secret name: use lower-case letters, digits and _, starting with a letter.`);
    // A shorter value cannot be told from ordinary text, so it could not be kept out of a result.
    if (secret.value.length < MIN_SECRET_LENGTH) throw new SecretsError(`The secret ${name} is shorter than ${String(MIN_SECRET_LENGTH)} characters, so it could not be kept out of results. Use a longer one.`);
    if (/[\r\n]/.test(secret.value)) throw new SecretsError(`The secret ${name} has a line break in it, which cannot be typed into a field.`);
    all.set(name, secret);
  }
  const values = Object.freeze(Object.fromEntries([...all].map(([name, s]) => [name, s.value])));
  return { names: () => [...all.keys()].sort(), get: (name) => all.get(name), values: () => values };
}

export const NO_SECRETS: SecretStore = secretStoreOf({});

/** A secrets file's names and values (or where each value is kept). Throws `SecretsError`, whose message quotes nothing of the file. */
export function parseSecretsFile(text: string, file: string): Record<string, FileEntry> {
  let raw: unknown;
  // The parser's own words quote the file, so they are not passed on.
  try { raw = JSON.parse(text); } catch { throw new SecretsError(`The secrets file ${file} is not valid JSON.`); }
  const parsed = fileSchema.safeParse(raw);
  if (!parsed.success) {
    const name = parsed.error.issues[0]?.path[0];
    throw new SecretsError(`The secrets file ${file} is not valid${typeof name === 'string' && ENTRY.test(name) ? ` at ${name}` : ''}: each name has a text, or { "value": a text, "origins": ["https://…"] }.`);
  }
  const out: Record<string, FileEntry> = {};
  for (const [name, s] of Object.entries(parsed.data)) {
    const rest = typeof s === 'string' ? undefined : { ...placesOf(s), ...accountOf(s) };
    out[name] = typeof s === 'string' ? s : 'store' in s ? { store: s.store, ...(s.at !== undefined ? { at: s.at } : {}), ...rest } : { value: s.value, ...rest };
  }
  return out;
}

/** The value of a secret the file says a secure store keeps, with its sites. Throws `SecretsError` naming the store and the secret. */
export function fromStore(name: string, e: StoredSecret, env: NodeJS.ProcessEnv): NamedSecret {
  const store = storeOf(e.store, env);
  const where = STORE_NAMES[e.store];
  if (store === undefined) throw new SecretsError(`The secret ${name} is kept in ${where}, which this runner can't reach here. Run it where you set it, or set ${name} again.`);
  let value: string | undefined;
  try { value = store.get(e.at ?? name); } catch (err) {
    throw new SecretsError(err instanceof SecureStoreError ? `${err.message} If it is locked, unlock it and start the runner again.` : `The secret ${name} could not be read from ${where}.`);
  }
  if (value === undefined) throw new SecretsError(`The secret ${name} is not in ${where} any more. Set it again: hoike-runner secrets set ${name}`);
  return { value, ...placesOf(e), ...accountOf(e) };
}

const accountOf = (e: { account?: string | undefined }): Pick<NamedSecret, 'account'> => (e.account !== undefined ? { account: e.account } : {});

/** Where a secret may be typed and for which products: everything of an entry but its value. */
export const placesOf = (e: { origins?: readonly string[] | undefined; sites?: readonly string[] | undefined; products?: readonly string[] | undefined }): Pick<NamedSecret, 'origins' | 'sites' | 'products'> => ({
  ...(e.origins !== undefined ? { origins: e.origins } : {}), ...(e.sites !== undefined ? { sites: e.sites } : {}), ...(e.products !== undefined ? { products: e.products } : {}),
});

/** The sites a person said yes to for a value, those said one by one to a runner from before they were confirmed together included. "The app's own" was never shown then, so it isn't one. */
export const confirmedOf = (s: Pick<NamedSecret, 'origins' | 'sites'>): readonly string[] => [...(s.origins ?? []), ...(s.sites ?? [])];

/**
 * Which of the sites Hoʻike accepts for an environment the value kept under `entry` may be typed on, besides those a person confirmed: all of them for the environment's own value. One
 * for any environment may be Production's or another product's as well. It takes them unless a person confirmed it for a Production site, or it is known to be for several products. One
 * from before products were recorded takes them only while no site was confirmed for it: so a role set up by an older runner goes on signing in with nobody asked.
 */
export function acceptedFor(entry: string, s: Pick<NamedSecret, 'origins' | 'sites' | 'products'>, accepted: AcceptedSites | undefined): readonly string[] {
  if (accepted === undefined) return [];
  if (nameOfEntry(entry).environment !== undefined) return accepted.sites;
  const confirmed = confirmedOf(s);
  const itsAlone = s.products !== undefined ? s.products.length === 1 : confirmed.length === 0;
  return itsAlone && !confirmed.some((site) => accepted.production.includes(site)) ? accepted.sites : [];
}

/**
 * The secrets a job on `at` may use, each under its name: its environment's own value, else the one for any environment. One bound to other products, or saved for another
 * environment only, reads as not saved, through the same lookup as a name nobody saved. Every value stays in `values()`, so redaction still takes out all of them.
 * In a job that makes a test account (`making`), the account's own two names are its values alone, pending or in use already: never what the role signs in with now.
 * With no `at` (Claude using this runner directly, where no job names a product or an environment), the values for any environment.
 */
export function secretsAt(store: SecretStore, at?: { product: string; environment: string; accepted?: AcceptedSites | undefined; making?: { id: string; names: readonly string[] } | undefined }): SecretStore {
  const get = (name: string): NamedSecret | undefined => {
    if (at === undefined) return store.get(name);
    const its = at.making?.names.includes(name) === true ? at.making.id : undefined;
    for (const entry of its !== undefined ? [pendingEntryOf(name, at.environment, its), entryOf(name, at.environment)] : [entryOf(name, at.environment), name]) {
      const s = store.get(entry);
      if (s === undefined || s.products?.includes(at.product) === false || (its !== undefined && s.account !== its)) continue;
      const accepted = acceptedFor(entry, s, at.accepted);
      return accepted.length === 0 ? s : { ...s, origins: [...new Set([...confirmedOf(s), ...accepted])] };
    }
    return undefined;
  };
  const names = (): string[] => [...new Set(store.names().map((e) => nameOfEntry(e).name))].filter((n) => get(n) !== undefined);
  return { names, get: (name) => (SECRET_NAME.test(name) ? get(name) : undefined), values: () => store.values() };
}

/** A site as a person types it (`https://login.example.com`, a final `/` allowed), as its origin: no path, no user name. Undefined: it is not one. */
export const siteOf = (typed: string): string | undefined => (/^https?:\/\/[^\s/@?#\\]+\/?$/i.test(typed) ? originOf(typed) : undefined);

const SESSION_VALUE = 'session-value-';

/** `values()` without what a job met on the way: the saved secrets' values alone. */
export const savedValuesOf = (values: Readonly<Record<string, string>>): Record<string, string> =>
  Object.fromEntries(Object.entries(values).filter(([k]) => !k.startsWith(SESSION_VALUE)));

/** One job's secrets, and the values it met on the way that are to be taken out of everything too (a session's tokens): never typed, only redacted. */
export interface JobSecrets extends SecretStore {
  /** Adds values to redact for the rest of the job. Too short a value is not one redaction could tell from text, and is left. */
  redactToo(values: Iterable<string>): void;
}

export function jobSecretsOf(store: SecretStore): JobSecrets {
  const extra = new Set<string>();
  let merged: Readonly<Record<string, string>> | undefined;
  return {
    names: () => store.names(),
    get: (name) => store.get(name),
    values: () => {
      if (extra.size === 0) return store.values();
      // Named apart from any secret (a secret's name has no dash), so nothing can take one of these for a secret to type.
      merged ??= Object.freeze({ ...store.values(), ...Object.fromEntries([...extra].map((v, i) => [`${SESSION_VALUE}${String(i + 1)}`, v])) });
      return merged;
    },
    redactToo: (values) => {
      for (const v of values) if (typeof v === 'string' && v.length >= MIN_SECRET_LENGTH && !extra.has(v)) { extra.add(v); merged = undefined; }
    },
  };
}

/**
 * Where the secrets file is: HOIKE_SECRETS_FILE, or else the one in this user's config folder (`ownFolder`: the runner makes that folder, readable by this user only). Undefined
 * when neither can be named. Only `env` is read, never the process's own home, so a test's environment is all there is.
 */
export function secretsFileOf(env: NodeJS.ProcessEnv): { path: string; ownFolder: boolean } | undefined {
  const named = env['HOIKE_SECRETS_FILE']?.trim();
  if (named !== undefined && named !== '') return { path: named, ownFolder: false };
  const config = env['XDG_CONFIG_HOME']?.trim() || (env['HOME']?.trim() ? join(env['HOME'].trim(), '.config') : '');
  return config !== '' ? { path: join(config, 'hoike-runner', 'secrets.json'), ownFolder: true } : undefined;
}

/** Throws `SecretsError` when the file at `path` belongs to another user (root aside), or others may read or change it. Nothing where there are no users (Windows). */
export function checkPrivateFile(path: string): void {
  if (typeof process.getuid !== 'function') return;
  const st = lstatSync(path);
  if (!st.isFile()) throw new SecretsError(`The secrets file ${path} is not a plain file.`);
  if (st.uid !== process.getuid() && st.uid !== 0) throw new SecretsError(`The secrets file ${path} belongs to another user. Use a file of your own, readable by you only.`);
  if ((st.mode & 0o077) !== 0) throw new SecretsError(`The secrets file ${path} can be read or changed by other users. Make it readable by you only: chmod 600 ${path}`);
}

/** The sites the secrets given as variables are typed on. Throws `SecretsError` for one that is no site. */
function envSites(env: NodeJS.ProcessEnv): string[] {
  return [...new Set((env[ENV_SITES] ?? '').split(/[\s,]+/).filter((s) => s !== '').map((s) => {
    const origin = siteOf(s);
    if (origin === undefined) throw new SecretsError(`${ENV_SITES} has ${s.slice(0, 100)}, which is not a site: give each as https://app.example.com, with no path.`);
    return origin;
  }))];
}

/** Reads the secrets file and the environment. Throws `SecretsError`. A file named by HOIKE_SECRETS_FILE is read only when it is this user's and nobody else may read or change it. */
export function loadSecrets(env: NodeJS.ProcessEnv, readFile?: (path: string) => string): SecretStore {
  const out: Record<string, string | NamedSecret> = {};
  const where = secretsFileOf(env);
  const file = where?.path;
  let text: string | undefined;
  if (where !== undefined) {
    const read = readFile ?? ((p: string): string => { if (!where.ownFolder) checkPrivateFile(p); return readFileSync(p, 'utf8'); });
    try { text = read(where.path); } catch (err) {
      if (err instanceof SecretsError) throw err;
      // The usual file is there only once a secret was set.
      const missing = (err as NodeJS.ErrnoException).code === 'ENOENT';
      if (missing && !where.ownFolder) throw new SecretsError(`The secrets file ${where.path} is not there. If the path is right and the file is new, make it first, holding {} and readable by you only (chmod 600).`);
      if (!missing) throw new SecretsError(`The secrets file ${where.path} could not be read.`);
    }
  }
  if (text !== undefined) for (const [name, e] of Object.entries(parseSecretsFile(text, file!))) out[name] = isStored(e) ? fromStore(name, e, env) : e;
  const origins = envSites(env);
  for (const [key, value] of Object.entries(env)) {
    if (!key.startsWith(ENV_PREFIX) || value === undefined || value === '') continue;
    const name = key.slice(ENV_PREFIX.length).toLowerCase();
    if (name in out) throw new SecretsError(`The secret ${name.slice(0, 60)} is both in the secrets file and in ${key.slice(0, 80)}. Keep one.`);
    out[name] = origins.length > 0 ? { value, origins } : value;
  }
  return secretStoreOf(out);
}

/** The environment without the secrets and the runner's own key: what a browser's processes are given. */
export const withoutSecrets = (env: NodeJS.ProcessEnv): NodeJS.ProcessEnv =>
  Object.fromEntries(Object.entries(env).filter(([k]) => !k.startsWith(ENV_PREFIX) && k !== 'HOIKE_SECRETS_FILE' && k !== 'HOIKE_RUNNER_KEY' && k !== 'HOIKE_RUNNER_KEY_FILE'));
