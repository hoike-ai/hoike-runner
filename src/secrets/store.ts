import { lstatSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { originSchema } from '../contract/parts.js';
import { MIN_SECRET_LENGTH } from '../contract/safety.js';

// Named secrets. The person who runs a runner gives it test passwords by name, in a mounted file or in environment variables. Everything
// else (jobs, steps, journeys, logs, results) says `{{secret.name}}`. Nothing here ever puts a value in a message, not even in "this file is not valid".
//   HOIKE_SECRETS_FILE=/run/secrets/hoike.json   {"owner_email": "owner@books.test", "owner_password": {"value": "…", "origins": ["https://staging.books.test"]}}
//                                                {"admin_password": {"value": "…", "sites": ["https://login.example-idp.test"]}}
//   HOIKE_SECRET_OWNER_PASSWORD=…                the secret owner_password
// With no HOIKE_SECRETS_FILE, the file `hoike-runner secrets set` writes is read, when there is one: <config>/hoike-runner/secrets.json.

export interface NamedSecret {
  value: string;
  /** The only sites it is typed on. */
  origins?: readonly string[];
  /**
   * Without `origins`: sites it may be typed on besides the app's own, allowed on this computer (`hoike-runner secrets set <name> --site <origin>`), such as an identity provider's.
   * With neither, it is typed only on the app's own sites: a site a sign-in recipe from Hoʻike adds is never enough.
   */
  sites?: readonly string[];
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
export const ENV_PREFIX = 'HOIKE_SECRET_';

const fileSchema = z.record(z.union([z.string(), z.object({ value: z.string(), origins: z.array(originSchema).min(1).max(50).optional(), sites: z.array(originSchema).min(1).max(50).optional() }).strict()]));

export function secretStoreOf(secrets: Readonly<Record<string, string | NamedSecret>>): SecretStore {
  const all = new Map<string, NamedSecret>();
  for (const [name, s] of Object.entries(secrets)) {
    const secret = typeof s === 'string' ? { value: s } : s;
    if (!SECRET_NAME.test(name)) throw new SecretsError(`"${name.slice(0, 60)}" is not a secret name: use lower-case letters, digits and _, starting with a letter.`);
    // A shorter value cannot be told from ordinary text, so it could not be kept out of a result.
    if (secret.value.length < MIN_SECRET_LENGTH) throw new SecretsError(`The secret ${name} is shorter than ${String(MIN_SECRET_LENGTH)} characters, so it could not be kept out of results. Use a longer one.`);
    if (/[\r\n]/.test(secret.value)) throw new SecretsError(`The secret ${name} has a line break in it, which cannot be typed into a field.`);
    all.set(name, secret);
  }
  const values = Object.freeze(Object.fromEntries([...all].map(([name, s]) => [name, s.value])));
  return { names: () => [...all.keys()].sort(), get: (name) => all.get(name), values: () => values };
}

export const NO_SECRETS: SecretStore = secretStoreOf({});

/** A secrets file's names and values. Throws `SecretsError`, whose message quotes nothing of the file. */
export function parseSecretsFile(text: string, file: string): Record<string, string | NamedSecret> {
  let raw: unknown;
  // The parser's own words quote the file, so they are not passed on.
  try { raw = JSON.parse(text); } catch { throw new SecretsError(`The secrets file ${file} is not valid JSON.`); }
  const parsed = fileSchema.safeParse(raw);
  if (!parsed.success) {
    const name = parsed.error.issues[0]?.path[0];
    throw new SecretsError(`The secrets file ${file} is not valid${typeof name === 'string' && SECRET_NAME.test(name) ? ` at ${name}` : ''}: each name has a text, or { "value": a text, "origins": ["https://…"] } or { "value": a text, "sites": ["https://…"] }.`);
  }
  const out: Record<string, string | NamedSecret> = {};
  for (const [name, s] of Object.entries(parsed.data)) out[name] = typeof s === 'string' ? s : { value: s.value, ...(s.origins !== undefined ? { origins: s.origins } : {}), ...(s.sites !== undefined ? { sites: s.sites } : {}) };
  return out;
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
      if (!(where.ownFolder && (err as NodeJS.ErrnoException).code === 'ENOENT')) throw new SecretsError(`The secrets file ${where.path} could not be read.`);
    }
  }
  if (text !== undefined) Object.assign(out, parseSecretsFile(text, file!));
  for (const [key, value] of Object.entries(env)) {
    if (!key.startsWith(ENV_PREFIX) || value === undefined || value === '') continue;
    const name = key.slice(ENV_PREFIX.length).toLowerCase();
    if (name in out) throw new SecretsError(`The secret ${name.slice(0, 60)} is both in the secrets file and in ${key.slice(0, 80)}. Keep one.`);
    out[name] = value;
  }
  return secretStoreOf(out);
}

/** The environment without the secrets and the runner's own key: what a browser's processes are given. */
export const withoutSecrets = (env: NodeJS.ProcessEnv): NodeJS.ProcessEnv =>
  Object.fromEntries(Object.entries(env).filter(([k]) => !k.startsWith(ENV_PREFIX) && k !== 'HOIKE_SECRETS_FILE' && k !== 'HOIKE_RUNNER_KEY' && k !== 'HOIKE_RUNNER_KEY_FILE'));
