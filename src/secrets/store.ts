import { readFileSync } from 'node:fs';
import { z } from 'zod';
import { originSchema } from '../contract/parts.js';
import { MIN_SECRET_LENGTH } from '../contract/safety.js';

// Named secrets. The person who runs a runner gives it test passwords by name, in a mounted file or in environment variables. Everything
// else (jobs, steps, journeys, logs, results) says `{{secret.name}}`. Nothing here ever puts a value in a message, not even in "this file is not valid".
//   HOIKE_SECRETS_FILE=/run/secrets/hoike.json   {"owner_email": "owner@books.test", "owner_password": {"value": "…", "origins": ["https://staging.books.test"]}}
//   HOIKE_SECRET_OWNER_PASSWORD=…                the secret owner_password

export interface NamedSecret {
  value: string;
  /** The only sites it is typed on. Absent: any site the browser may be on. */
  origins?: readonly string[];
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

const NAME = /^[a-z][a-z0-9_]{0,59}$/;
const ENV_PREFIX = 'HOIKE_SECRET_';

const fileSchema = z.record(z.union([z.string(), z.object({ value: z.string(), origins: z.array(originSchema).min(1).max(50).optional() }).strict()]));

export function secretStoreOf(secrets: Readonly<Record<string, string | NamedSecret>>): SecretStore {
  const all = new Map<string, NamedSecret>();
  for (const [name, s] of Object.entries(secrets)) {
    const secret = typeof s === 'string' ? { value: s } : s;
    if (!NAME.test(name)) throw new SecretsError(`"${name.slice(0, 60)}" is not a secret name: use lower-case letters, digits and _, starting with a letter.`);
    // A shorter value cannot be told from ordinary text, so it could not be kept out of a result.
    if (secret.value.length < MIN_SECRET_LENGTH) throw new SecretsError(`The secret ${name} is shorter than ${String(MIN_SECRET_LENGTH)} characters, so it could not be kept out of results. Use a longer one.`);
    if (/[\r\n]/.test(secret.value)) throw new SecretsError(`The secret ${name} has a line break in it, which cannot be typed into a field.`);
    all.set(name, secret);
  }
  const values = Object.freeze(Object.fromEntries([...all].map(([name, s]) => [name, s.value])));
  return { names: () => [...all.keys()].sort(), get: (name) => all.get(name), values: () => values };
}

export const NO_SECRETS: SecretStore = secretStoreOf({});

/** Reads the mounted file and the environment. Throws `SecretsError`. */
export function loadSecrets(env: NodeJS.ProcessEnv, readFile: (path: string) => string = (p) => readFileSync(p, 'utf8')): SecretStore {
  const out: Record<string, string | NamedSecret> = {};
  const file = env['HOIKE_SECRETS_FILE']?.trim();
  if (file !== undefined && file !== '') {
    let text: string;
    try { text = readFile(file); } catch { throw new SecretsError(`The secrets file ${file} could not be read.`); }
    let raw: unknown;
    // The parser's own words quote the file, so they are not passed on.
    try { raw = JSON.parse(text); } catch { throw new SecretsError(`The secrets file ${file} is not valid JSON.`); }
    const parsed = fileSchema.safeParse(raw);
    if (!parsed.success) {
      const name = parsed.error.issues[0]?.path[0];
      throw new SecretsError(`The secrets file ${file} is not valid${typeof name === 'string' && NAME.test(name) ? ` at ${name}` : ''}: each name has a text, or { "value": a text, "origins": ["https://…"] }.`);
    }
    for (const [name, s] of Object.entries(parsed.data)) out[name] = typeof s === 'string' ? s : { value: s.value, ...(s.origins !== undefined ? { origins: s.origins } : {}) };
  }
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
