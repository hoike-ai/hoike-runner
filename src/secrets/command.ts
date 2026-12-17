import { readFileSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { originOf } from '../contract/parts.js';
import type { SignInNeed } from '../contract/transport.js';
import { ownFolder, writePrivateFile } from '../setup/files.js';
import { ENV_PREFIX, SECRET_NAME, SecretsError, loadSecrets, parseSecretsFile, secretStoreOf, secretsFileOf, type NamedSecret, type SecretStore } from './store.js';

export { secretsFileOf } from './store.js';

// `hoike-runner secrets set <name>` and `hoike-runner secrets list`. The person types a test password at a prompt that does not show it, and the runner keeps it in its
// secrets file, mode 600. Only names are ever said: by this command, by `list`, and by the runner when it starts. Never an agent: it takes no value from a pipe or the command line,
// so a value never sits in a transcript, in shell history or in a process list.

export interface SecretsCommandDeps {
  env: NodeJS.ProcessEnv;
  say: (line: string) => void;
  /** Is a person at a terminal? `set` asks nobody else. */
  interactive: boolean;
  /** Asks at the terminal without echoing what is typed. Undefined: the person stopped (Ctrl+C or Ctrl+D). */
  ask: (prompt: string) => Promise<string | undefined>;
  /** What the product's roles need, from Hoʻike, when a key for it is here. Absent or failing: `list` says names only. */
  needs?: () => Promise<readonly SignInNeed[]>;
}

const USAGE = 'usage: hoike-runner secrets set <name> [--site <origin>]... | secrets list';
const setHint = (name: string): string => `Run hoike-runner secrets set ${name} and type the value at the prompt.`;

/** 0 done, 2 asked wrongly, 78 something to fix first (the file), 1 the value was refused. */
export async function runSecretsCommand(argv: readonly string[], deps: SecretsCommandDeps): Promise<number> {
  const [sub, ...rest] = argv;
  if (sub === 'set') return set(rest, deps);
  if (sub === 'list' && rest.length === 0) return list(deps);
  deps.say(USAGE);
  return sub === undefined || sub === '--help' || sub === '-h' ? 0 : 2;
}

/** `--site <origin>` pairs after the name, as origins; undefined when anything else is there (it could be a value, which is never read or repeated). */
function sitesIn(args: readonly string[]): string[] | undefined {
  const sites: string[] = [];
  for (let i = 0; i < args.length; i += 2) {
    const site = args[i] === '--site' ? args[i + 1] : undefined;
    // An origin as the browser says it: no path, no user name, nothing a shell or a file could take for more.
    const origin = site !== undefined && /^https?:\/\/[^\s/@]+\/?$/i.test(site) ? originOf(site) : undefined;
    if (origin === undefined) return undefined;
    if (!sites.includes(origin)) sites.push(origin);
  }
  return sites;
}

async function set(args: readonly string[], deps: SecretsCommandDeps): Promise<number> {
  const { say } = deps;
  const sites = sitesIn(args.slice(1));
  if (!deps.interactive || (sites === undefined && args.slice(1).some((a) => a !== '--site' && !/^https?:\/\//i.test(a)))) {
    say('hoike-runner secrets set asks for the value at a prompt that doesn’t show it. Run it in a terminal and type the value there: it never takes one from a pipe or the command line.');
    return 2;
  }
  if (sites === undefined) { say('After the name, give each site as --site and its origin, as in --site https://login.example.com: an address with no path.'); return 2; }
  const [name] = args;
  if (name === undefined) { say(USAGE); return 2; }
  if (!SECRET_NAME.test(name)) {
    say(`"${name.slice(0, 60)}" is not a secret name: use lower-case letters, digits and _, starting with a letter, as in admin_password.`);
    return 2;
  }
  const where = secretsFileOf(deps.env);
  if (where === undefined) { say('There is nowhere to keep it: set HOME, or HOIKE_SECRETS_FILE to the file to use.'); return 78; }
  // Read before asking, so a file that can't be used costs nobody their typing.
  let had: string | NamedSecret | undefined;
  try {
    if (!where.ownFolder) checkFolder(dirname(where.path));
    had = readFileOf(where.path)[name];
  } catch (err) { say(err instanceof SecretsError ? err.message : 'The secrets file could not be read.'); return 78; }
  // Allowing a site for a value that is there asks nothing more: the person at this terminal says where it may be typed.
  if (had !== undefined && sites.length > 0) {
    try { allowSites(where, name, sites); } catch (err) {
      say(err instanceof SecretsError ? `${err.message} Nothing was saved.` : 'The secrets file could not be written. Nothing was saved.');
      return err instanceof SecretsError ? 1 : 78;
    }
    const limited = typeof had === 'object' && had.origins !== undefined;
    say(`${name} may now be typed on ${sites.join(', ')}${limited ? '' : ' too, besides your app’s own sites'}. Restart the runner to use it.`);
    return 0;
  }
  const value = await deps.ask(`Value for ${name} (not shown): `);
  if (value === undefined) { say('Nothing was saved.'); return 1; }
  const again = await deps.ask('Type it again: ');
  if (again === undefined) { say('Nothing was saved.'); return 1; }
  if (again !== value) { say('The two values didn’t match. Nothing was saved; run it again.'); return 1; }
  try {
    setSecret(where, name, value);
    if (sites.length > 0) allowSites(where, name, sites);
  } catch (err) {
    say(err instanceof SecretsError ? `${err.message} Nothing was saved.` : 'The secrets file could not be written. Nothing was saved.');
    return err instanceof SecretsError ? 1 : 78;
  }
  say(`Saved ${name} in ${where.path}${sites.length > 0 ? `, to be typed on ${sites.join(', ')} too, besides your app’s own sites` : ''}. The runner reads it when it starts: restart it to use the new value.`);
  return 0;
}

/** A folder others may change could have the file swapped under the runner. Throws `SecretsError`. Nothing where there are no users (Windows). */
function checkFolder(folder: string): void {
  if (typeof process.getuid !== 'function') return;
  let mode: number;
  try { mode = statSync(folder).mode; } catch { throw new SecretsError(`The folder ${folder} could not be read.`); }
  if ((mode & 0o022) !== 0) throw new SecretsError(`The folder ${folder} can be changed by other users, so a secrets file there isn’t safe. Use a folder only you can change.`);
}

/** The file's secrets; none when it is not there yet. Throws `SecretsError`. */
function readFileOf(path: string): Record<string, string | NamedSecret> {
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return {};
    throw new SecretsError(`The secrets file ${path} could not be read.`);
  }
  return parseSecretsFile(text, path);
}

/**
 * Puts `value` in the file under `name`, keeping the sites it was limited to, and every other secret. The value is judged as the runner will judge it when it starts. Written whole
 * to a new file of mode 600 and moved into place. Throws `SecretsError` (no value in it) for a value or a file that can't be used.
 */
export function setSecret(where: { path: string; ownFolder: boolean }, name: string, value: string): { name: string; path: string } {
  const all = readFileOf(where.path);
  const was = all[name];
  all[name] = typeof was === 'object' && (was.origins !== undefined || was.sites !== undefined) ? { value, ...(was.origins !== undefined ? { origins: was.origins } : {}), ...(was.sites !== undefined ? { sites: was.sites } : {}) } : value;
  writeAll(where, all);
  return { name, path: where.path };
}

/**
 * Lets the value of `name` be typed on `sites`: added to the sites it is limited to, when it is; else to the sites it may be typed on besides the app's own. The value is
 * kept as it is. Throws `SecretsError` when there is no such value in the file.
 */
export function allowSites(where: { path: string; ownFolder: boolean }, name: string, sites: readonly string[]): void {
  const all = readFileOf(where.path);
  const was = all[name];
  if (was === undefined) throw new SecretsError(`There is no secret named ${name} in ${where.path}.`);
  const s: NamedSecret = typeof was === 'string' ? { value: was } : was;
  const add = (to: readonly string[] | undefined): string[] => [...new Set([...(to ?? []), ...sites])];
  all[name] = s.origins !== undefined ? { value: s.value, origins: add(s.origins) } : { value: s.value, sites: add(s.sites) };
  writeAll(where, all);
}

function writeAll(where: { path: string; ownFolder: boolean }, all: Record<string, string | NamedSecret>): void {
  secretStoreOf(all);
  if (where.ownFolder) ownFolder(join(where.path, '..'));
  writePrivateFile(where.path, `${JSON.stringify(all, null, 2)}\n`);
}

async function list(deps: SecretsCommandDeps): Promise<number> {
  const { say, env } = deps;
  let store: SecretStore;
  try { store = loadSecrets(env); } catch (err) { say(err instanceof SecretsError ? err.message : 'The secrets could not be read.'); return 78; }
  const needs = deps.needs !== undefined ? await deps.needs().catch((): readonly SignInNeed[] => []) : [];
  const names = store.names();
  if (names.length === 0 && needs.length === 0) {
    say('No secrets yet. Add one with hoike-runner secrets set <name>, as in hoike-runner secrets set owner_password.');
    return 0;
  }
  const fromEnv = new Set(Object.keys(env).filter((k) => k.startsWith(ENV_PREFIX) && (env[k] ?? '') !== '').map((k) => k.slice(ENV_PREFIX.length).toLowerCase()));
  const width = Math.max(0, ...names.map((n) => n.length));
  for (const n of names) {
    const who = whoNeeds(needs, n);
    say(`${n.padEnd(width)}${fromEnv.has(n) ? '  (environment)' : '               '}  ${sitesOf(store.get(n)!)}${who !== '' ? `  needed by ${who}` : ''}`.trimEnd());
  }
  for (const line of missingSecrets(needs, store)) say(line);
  return 0;
}

/** Where a secret is typed, in words. */
const sitesOf = (s: NamedSecret): string =>
  s.origins !== undefined ? `only on ${s.origins.join(', ')}` : `on your app’s own sites${s.sites !== undefined ? ` and ${s.sites.join(', ')}` : ''}`;

const whoNeeds = (needs: readonly SignInNeed[], name: string): string =>
  needs.filter((r) => r.names.includes(name)).map((r) => `${r.roleName} (${r.product})`).join(', ');

/** One line for each name a role needs and the runner doesn't have, saying who needs it and how to add it. Names only. */
export function missingSecrets(needs: readonly SignInNeed[], store: Pick<SecretStore, 'names'>): string[] {
  const have = new Set(store.names());
  const missing = [...new Set(needs.flatMap((r) => r.names))].filter((n) => !have.has(n)).sort();
  return missing.map((n) => `Missing: ${n}, needed by ${whoNeeds(needs, n)}. ${setHint(n)}`);
}

/** At start: asks Hoʻike what the roles need and says each name this runner lacks. Says nothing when Hoʻike can't answer: the runner starts all the same. */
export async function warnMissingSecrets(client: { signInNames?: () => Promise<readonly SignInNeed[]> }, store: Pick<SecretStore, 'names'>, log: (line: string) => void): Promise<void> {
  if (client.signInNames === undefined) return;
  let needs: readonly SignInNeed[];
  try { needs = await client.signInNames(); } catch { return; }
  for (const line of missingSecrets(needs, store)) log(line);
}

/**
 * Reads a line at the terminal without showing it. Ctrl+C or Ctrl+D: undefined. Backspace takes back a character. The prompt goes to stderr, so nothing of this is in stdout.
 */
export function askHidden(prompt: string, input: NodeJS.ReadStream = process.stdin, output: NodeJS.WriteStream = process.stderr): Promise<string | undefined> {
  return new Promise((resolve) => {
    output.write(prompt);
    let typed = '';
    const wasRaw = input.isRaw;
    input.setRawMode(true);
    input.resume();
    input.setEncoding('utf8');
    const done = (value: string | undefined): void => {
      input.off('data', onData);
      input.setRawMode(wasRaw);
      input.pause();
      output.write('\n');
      resolve(value);
    };
    const onData = (chunk: string): void => {
      for (const ch of chunk) {
        if (ch === '\r' || ch === '\n') { done(typed); return; }
        if (ch === '\u0003' || ch === '\u0004') { done(undefined); return; }
        if (ch === '\u007f' || ch === '\b') { typed = typed.slice(0, -1); continue; }
        if (ch >= ' ') typed += ch;
      }
    };
    input.on('data', onData);
  });
}
