import { readFileSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { originOf } from '../contract/parts.js';
import type { SignInNeed } from '../contract/transport.js';
import { ownFolder, writePrivateFile } from '../setup/files.js';
import { savedSessionsOf, type SavedSessions } from './saved-sessions.js';
import { STORE_NAMES, SecureStoreError, secureStoreFor, storeOf, type SecureStore, type StoreKind } from './secure-store.js';
import { ENV_PREFIX, SECRET_NAME, SecretsError, entryOf, isStored, loadSecrets, nameOfEntry, parseSecretsFile, placesOf, secretStoreOf, secretsFileOf, type FileEntry, type NamedSecret, type SecretStore } from './store.js';

export { secretsFileOf } from './store.js';

// `hoike-runner secrets set <name>` and `hoike-runner secrets list`. The person types a test password at a prompt that does not show it, and the runner keeps it in its
// secrets file, mode 600. Only names are ever said: by this command, by `list`, and by the runner when it starts. Never an agent: it takes no value from a pipe or the command line,
// so a value never sits in a transcript, in shell history or in a process list.
// Where the computer has a secure store (the macOS Keychain, the Windows Credential Manager, the Secret Service), the value goes there and the file says only where (PW1).
// `secrets unset <name>` deletes one, and `secrets clear-sessions` deletes the signed-in sessions the runner keeps; setting or unsetting a value deletes the sessions that used it.

export interface SecretsCommandDeps {
  env: NodeJS.ProcessEnv;
  say: (line: string) => void;
  /** Is a person at a terminal? `set` asks nobody else. */
  interactive: boolean;
  /** Asks at the terminal without echoing what is typed. Undefined: the person stopped (Ctrl+C or Ctrl+D). */
  ask: (prompt: string) => Promise<string | undefined>;
  /** Asks at the terminal, showing what is typed: the yes or no before a site is allowed. Undefined: the person stopped. */
  confirm: (prompt: string) => Promise<string | undefined>;
  /** What the product's roles need, from Hoʻike, when a key for it is here. Absent or failing: `list` says names only. */
  needs?: () => Promise<readonly SignInNeed[]>;
  /** Which system's secure store to use. Default: this one. A seam for tests. */
  platform?: NodeJS.Platform;
  /** The addresses of the apps this computer runs a runner for, as setup recorded them. */
  apps?: () => readonly string[];
  /** The products setup signed this computer in for: the key a person names, and the id jobs name (absent in a record written before it was kept). */
  products?: () => ReadonlyArray<{ key: string; id?: string | undefined }>;
}

const PICKED_UP = 'A running runner picks this up by itself.';

/** For a password that may be typed on the app's own address only: names it (`label`), and gives the line that allows a sign-in page elsewhere (`which`: how that line names it). */
function sayOwnAddressOnly(which: string, label: string, deps: SecretsCommandDeps): void {
  const apps = [...new Set((deps.apps?.() ?? []).flatMap((a) => originOf(a) ?? []))];
  deps.say(`No --site was given, so ${label} will only be typed on your app’s own address${apps.length > 0 ? ` (${apps.join(', ')})` : ''}. If your sign-in page is on another site, add it:`);
  deps.say(`  hoike-runner secrets set ${which} --site https://login.example.com`);
}

const USAGE = 'usage: hoike-runner secrets set <name> [--site <origin>]... [--product <key>]... [--environment <name>] | secrets unset <name> [--environment <name>] | secrets list | secrets clear-sessions';
type Named = { id: string; name: string };
/** An environment as a command line takes it: its name, or its id when the name isn't one plain word. */
const inCommand = (e: Named): string => (/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(e.name) ? e.name : e.id);
const setHint = (name: string, environment?: Named): string => `Run hoike-runner secrets set ${name}${environment !== undefined ? ` --environment ${inCommand(environment)}` : ''} and type the value at the prompt.`;

/** 0 done, 2 asked wrongly, 78 something to fix first (the file), 1 the value was refused. */
export async function runSecretsCommand(argv: readonly string[], deps: SecretsCommandDeps): Promise<number> {
  const [sub, ...rest] = argv;
  if (sub === 'set') return set(rest, deps);
  if (sub === 'list' && rest.length === 0) return list(deps);
  if (sub === 'unset' && (rest.length === 1 || (rest.length === 3 && rest[1] === '--environment'))) return unset(rest[0]!, rest[2], deps);
  if (sub === 'clear-sessions' && rest.length === 0) return clearSessions(deps);
  deps.say(USAGE);
  return sub === undefined || sub === '--help' || sub === '-h' ? 0 : 2;
}

/**
 * `--site <origin>`, `--product <key>` and one `--environment <name>` after the name; undefined when anything else is there (it could be a value, which is never read or
 * repeated). A site is an origin as the browser says it: no path, no user name, nothing a shell or a file could take for more. A product key is letters, digits, `-` and `_`.
 */
function optionsIn(args: readonly string[]): { sites: string[]; products: string[]; environment?: string } | undefined {
  const sites: string[] = [];
  const products: string[] = [];
  let environment: string | undefined;
  for (let i = 0; i < args.length; i += 2) {
    const [flag, v] = [args[i], args[i + 1]];
    if (flag === '--environment' && v !== undefined && v.trim() !== '' && environment === undefined) { environment = v; continue; }
    if (flag === '--product' && v !== undefined && /^[A-Za-z0-9][A-Za-z0-9_-]{0,199}$/.test(v)) { if (!products.includes(v)) products.push(v); continue; }
    const origin = flag === '--site' && v !== undefined && /^https?:\/\/[^\s/@]+\/?$/i.test(v) ? originOf(v) : undefined;
    if (origin === undefined) return undefined;
    if (!sites.includes(origin)) sites.push(origin);
  }
  return { sites, products, ...(environment !== undefined ? { environment } : {}) };
}

/**
 * The environment called `asked` (its name or id) and its product, as Hoʻike names them with what the roles need. Undefined, with what was said, when it names none like that or
 * more than one: a value is never kept for an environment that was guessed.
 */
async function environmentFor(asked: string, products: readonly string[], deps: SecretsCommandDeps): Promise<(Named & { product: string }) | undefined> {
  const known = new Map<string, Named & { product: string }>();
  for (const r of await neededBy(deps)) {
    if (r.environment !== undefined && (products.length === 0 || products.includes(r.product))) known.set(r.environment.id, { ...r.environment, product: r.product });
  }
  const all = [...known.values()];
  const found = all.filter((e) => e.id === asked || e.name === asked);
  if (found.length === 1) return found[0];
  deps.say(found.length > 1 ? `${found.map((e) => e.product).join(' and ')} each have an environment ${asked}. Say which with --product. Nothing was changed.`
    : `${asked.slice(0, 100)} is not an environment Hoʻike names for the roles that sign in here${all.length > 0 ? ` (${all.map((e) => e.name).join(', ')})` : ''}. Nothing was changed.`);
  return undefined;
}

/** What the roles need, or nothing when Hoʻike can't say. */
const neededBy = async (deps: SecretsCommandDeps): Promise<readonly SignInNeed[]> => deps.needs?.().catch((): readonly SignInNeed[] => []) ?? [];

/**
 * The product ids a secret set now is for: the products named with `--product`, else every product setup signed this computer in for. Undefined, with what was said, when a
 * name is no product of this computer's. An empty list: none is known by id here (a setup from before ids were kept), and the secret is for every product.
 */
function productsFor(named: readonly string[], deps: SecretsCommandDeps): string[] | undefined {
  const here = deps.products?.() ?? [];
  const unknown = named.filter((k) => !here.some((p) => p.key === k));
  if (unknown.length > 0) {
    deps.say(`${unknown.join(', ')} ${unknown.length === 1 ? 'is not a product' : 'are not products'} this computer was set up for${here.length > 0 ? ` (${here.map((p) => p.key).join(', ')})` : ''}. Nothing was saved.`);
    return undefined;
  }
  const chosen = named.length > 0 ? here.filter((p) => named.includes(p.key)) : here;
  if (chosen.some((p) => p.id === undefined)) deps.say(`Run hoike-runner setup again for ${chosen.filter((p) => p.id === undefined).map((p) => p.key).join(', ')} to keep secrets to that product: until then, they are for every product on this computer.`);
  return chosen.some((p) => p.id === undefined) ? [] : chosen.map((p) => p.id!);
}

async function set(args: readonly string[], deps: SecretsCommandDeps): Promise<number> {
  const { say } = deps;
  const options = optionsIn(args.slice(1));
  const sites = options?.sites;
  if (!deps.interactive || (options === undefined && args.slice(1).some((a) => a !== '--site' && a !== '--product' && a !== '--environment' && !/^https?:\/\//i.test(a)))) {
    say('hoike-runner secrets set asks for the value at a prompt that doesn’t show it. Run it in a terminal and type the value there: it never takes one from a pipe or the command line.');
    return 2;
  }
  if (sites === undefined) { say('After the name, give each site as --site and its origin, as in --site https://login.example.com: an address with no path.'); return 2; }
  const [bare] = args;
  if (bare === undefined) { say(USAGE); return 2; }
  if (!SECRET_NAME.test(bare)) {
    say(`"${bare.slice(0, 60)}" is not a secret name: use lower-case letters, digits and _, starting with a letter, as in admin_password.`);
    return 2;
  }
  const environment = options!.environment !== undefined ? await environmentFor(options!.environment, options!.products, deps) : undefined;
  if (options!.environment !== undefined && environment === undefined) return 2;
  // What it is kept under, and what a person reads.
  const name = entryOf(bare, environment?.id);
  const label = environment !== undefined ? `${bare} for ${environment.name}` : bare;
  // A secret is for the products this computer was set up for (or those named): a job for another product finds no secret of this name. An environment is one product's.
  const products = productsFor(environment !== undefined && (deps.products?.() ?? []).length > 0 ? [environment.product] : options!.products, deps);
  if (products === undefined) return 2;
  const forWhom = environment !== undefined ? ` It is for the environment ${environment.name} only.` : products.length > 0 ? ` It is for ${productKeys(products, deps).join(', ')} only.` : '';
  const where = secretsFileOf(deps.env);
  if (where === undefined) { say('There is nowhere to keep it: set HOME, or HOIKE_SECRETS_FILE to the file to use.'); return 78; }
  // Read before asking, so a file that can't be used costs nobody their typing.
  let had: FileEntry | undefined;
  try {
    if (!where.ownFolder) checkFolder(dirname(where.path));
    had = readFileOf(where.path)[name];
  } catch (err) { say(err instanceof SecretsError ? err.message : 'The secrets file could not be read.'); return 78; }
  // Every site not allowed yet is confirmed by the person, one by one: a line with --site may have been copied from somewhere that chose the site. One no saves nothing.
  const allowed = typeof had === 'object' ? had.origins ?? had.sites ?? [] : [];
  for (const site of sites.filter((s) => !allowed.includes(s))) {
    const answer = await deps.confirm(`Type the password for ${label} on ${site}? [y/N] `);
    if (!/^y(es)?$/i.test(answer?.trim() ?? '')) { say('Nothing was saved.'); return 1; }
  }
  // A value that is there is not asked for again.
  const named = options!.products.length > 0;
  if (had !== undefined && (sites.length > 0 || named)) {
    try {
      if (sites.length > 0) allowSites(where, name, sites);
      if (named) keepToProducts(where, name, products);
    } catch (err) {
      say(err instanceof SecretsError ? `${err.message} Nothing was saved.` : 'The secrets file could not be written. Nothing was saved.');
      return err instanceof SecretsError ? 1 : 78;
    }
    const limited = typeof had === 'object' && had.origins !== undefined;
    // Where a password may be typed changed: a session signed in under the old sites is not kept.
    savedSessionsOf(deps.env)?.dropNaming([bare]);
    say(`${sites.length > 0 ? `${label} may now be typed on ${sites.join(', ')}${limited ? '' : ' too, besides your app’s own sites'}.` : `${label} is kept.`}${named ? forWhom : ''} ${PICKED_UP}`);
    return 0;
  }
  const value = await deps.ask(`Value for ${label} (not shown): `);
  if (value === undefined) { say('Nothing was saved.'); return 1; }
  const again = await deps.ask('Type it again: ');
  if (again === undefined) { say('Nothing was saved.'); return 1; }
  if (again !== value) { say('The two values didn’t match. Nothing was saved; run it again.'); return 1; }
  const secure = secureStoreFor(deps.env, deps.platform);
  let held: StoreKind | 'file';
  let fellBack = '';
  try {
    try {
      held = setSecret(where, name, value, secure, products).held;
    } catch (err) {
      if (!(err instanceof SecureStoreError)) throw err;
      // The store said no (locked, refused): the file, as on a computer with none, and the person is told.
      fellBack = `${err.message} `;
      held = setSecret(where, name, value, undefined, products).held;
    }
    if (sites.length > 0) allowSites(where, name, sites);
  } catch (err) {
    say(err instanceof SecretsError ? `${err.message} Nothing was saved.` : 'The secrets file could not be written. Nothing was saved.');
    return err instanceof SecretsError ? 1 : 78;
  }
  // Kept in a store before and not now: the old copy goes.
  if (isStored(had) && had.store !== held) { try { storeOf(had.store, deps.env)?.delete(name); } catch { /* it stays there, unused */ } }
  // A new value: the sessions signed in with the old one are not trusted again.
  savedSessionsOf(deps.env)?.dropNaming([bare]);
  const at = held === 'file' ? where.path : `${STORE_NAMES[held]} (its sites in ${where.path})`;
  say(`${fellBack}Saved ${label} in ${at}${sites.length > 0 ? `, to be typed on ${sites.join(', ')} too, besides your app’s own sites` : ''}.${forWhom} ${PICKED_UP}`);
  const kept = typeof had === 'object' && (had.origins !== undefined || had.sites !== undefined);
  if (sites.length === 0 && !kept) sayOwnAddressOnly(`${bare}${environment !== undefined ? ` --environment ${inCommand(environment)}` : ''}`, label, deps);
  return 0;
}

async function unset(bare: string, inEnvironment: string | undefined, deps: SecretsCommandDeps): Promise<number> {
  const { say, env } = deps;
  if (!SECRET_NAME.test(bare)) { say(`"${bare.slice(0, 60)}" is not a secret name.`); return 2; }
  const environment = inEnvironment !== undefined ? await environmentFor(inEnvironment, [], deps) : undefined;
  if (inEnvironment !== undefined && environment === undefined) return 2;
  const name = entryOf(bare, environment?.id);
  const label = environment !== undefined ? `${bare} for ${environment.name}` : bare;
  const where = secretsFileOf(env);
  let had: FileEntry | undefined;
  try { had = where !== undefined ? readFileOf(where.path)[name] : undefined; } catch (err) { say(err instanceof SecretsError ? err.message : 'The secrets file could not be read.'); return 78; }
  const sessions = savedSessionsOf(env)?.dropNaming([bare]) ?? 0;
  const gone = sessions > 0 ? ` and ${String(sessions)} saved sign-in${sessions === 1 ? '' : 's'} that used it` : '';
  if (had === undefined || where === undefined) {
    const inEnv = (env[`${ENV_PREFIX}${name.toUpperCase()}`] ?? '') !== '';
    say(inEnv ? `${name} comes from ${ENV_PREFIX}${name.toUpperCase()} in the environment: take it out there.${gone !== '' ? ` Deleted${gone}.` : ''}` : `There is no secret named ${label}.${gone !== '' ? ` Deleted${gone}.` : ''}`);
    return inEnv ? 0 : 1;
  }
  try {
    if (isStored(had)) storeOf(had.store, env)?.delete(name);
    const all = readFileOf(where.path);
    delete all[name];
    writeAll(where, all);
  } catch (err) {
    say(err instanceof SecretsError || err instanceof SecureStoreError ? err.message : 'The secrets file could not be written.');
    return 78;
  }
  say(`Deleted ${label}${isStored(had) ? ` from ${STORE_NAMES[had.store]}` : ''}${gone}. ${PICKED_UP}`);
  return 0;
}

async function clearSessions(deps: SecretsCommandDeps): Promise<number> {
  const n = savedSessionsOf(deps.env)?.clear() ?? 0;
  deps.say(n === 0 ? 'There were no saved sign-ins.' : `Deleted ${String(n)} saved sign-in${n === 1 ? '' : 's'}. Each role signs in again on its next job.`);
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
function readFileOf(path: string): Record<string, FileEntry> {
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
 * Puts `value` under `name`, keeping the sites it was limited to, and every other secret. The value is judged as the runner will judge it when it starts. With `secure`, the
 * value goes to that store and the file says only where; else into the file. The file is written whole to a new file of mode 600 and moved into place. Throws `SecretsError`
 * (no value in it) for a value or a file that can't be used, and `SecureStoreError` when the store refused it (the file is then unchanged).
 */
export function setSecret(where: { path: string; ownFolder: boolean }, name: string, value: string, secure?: SecureStore, products?: readonly string[]): { name: string; path: string; held: StoreKind | 'file' } {
  secretStoreOf({ [name]: value });
  const all = readFileOf(where.path);
  const was = all[name];
  // The sites it had stay; so do its products, unless this names them.
  const sites = { ...(typeof was === 'object' ? placesOf(was) : {}), ...(products !== undefined && products.length > 0 ? { products } : {}) };
  if (secure !== undefined) {
    secure.set(name, value);
    all[name] = { store: secure.kind, ...sites };
  } else {
    all[name] = Object.keys(sites).length > 0 ? { value, ...sites } : value;
  }
  writeAll(where, all);
  return { name, path: where.path, held: secure?.kind ?? 'file' };
}

/**
 * Lets the value of `name` be typed on `sites`: added to the sites it is limited to, when it is; else to the sites it may be typed on besides the app's own. The value is
 * kept as it is. Throws `SecretsError` when there is no such value in the file.
 */
export function allowSites(where: { path: string; ownFolder: boolean }, name: string, sites: readonly string[]): void {
  const all = readFileOf(where.path);
  const was = all[name];
  if (was === undefined) throw new SecretsError(`There is no secret named ${name} in ${where.path}.`);
  const s: Exclude<FileEntry, string> = typeof was === 'string' ? { value: was } : was;
  const add = (to: readonly string[] | undefined): string[] => [...new Set([...(to ?? []), ...sites])];
  const held = { ...(isStored(s) ? { store: s.store } : { value: s.value }), ...(s.products !== undefined ? { products: s.products } : {}) } as { value: string } | { store: StoreKind };
  all[name] = s.origins !== undefined ? { ...held, origins: add(s.origins) } : { ...held, sites: add(s.sites) };
  writeAll(where, all);
}

/** Keeps the secret `name` to the products `ids`; an empty list: for every product. The value and its sites are kept as they are. Throws `SecretsError` when there is none. */
export function keepToProducts(where: { path: string; ownFolder: boolean }, name: string, ids: readonly string[]): void {
  const all = readFileOf(where.path);
  const was = all[name];
  if (was === undefined) throw new SecretsError(`There is no secret named ${name} in ${where.path}.`);
  const s: Exclude<FileEntry, string> = typeof was === 'string' ? { value: was } : was;
  const { products: _old, ...rest } = s;
  const next = { ...rest, ...(ids.length > 0 ? { products: ids } : {}) } as Exclude<FileEntry, string>;
  all[name] = !isStored(next) && next.origins === undefined && next.sites === undefined && next.products === undefined ? next.value : next;
  writeAll(where, all);
}

/** The keys of product ids, as setup recorded them; an id it has no key for is said as it is. */
const productKeys = (ids: readonly string[], deps: SecretsCommandDeps): string[] => {
  const here = deps.products?.() ?? [];
  return ids.map((id) => here.find((p) => p.id === id)?.key ?? id);
};

function writeAll(where: { path: string; ownFolder: boolean }, all: Record<string, FileEntry>): void {
  secretStoreOf(Object.fromEntries(Object.entries(all).filter((e): e is [string, string | NamedSecret] => !isStored(e[1]))));
  if (where.ownFolder) ownFolder(join(where.path, '..'));
  writePrivateFile(where.path, `${JSON.stringify(all, null, 2)}\n`);
}

async function list(deps: SecretsCommandDeps): Promise<number> {
  const { say, env } = deps;
  let store: SecretStore;
  try { store = loadSecrets(env); } catch (err) { say(err instanceof SecretsError ? err.message : 'The secrets could not be read.'); return 78; }
  const needs = await neededBy(deps);
  const names = store.names();
  const environments = new Map(needs.flatMap((r) => (r.environment !== undefined ? [[r.environment.id, r.environment.name] as const] : [])));
  const labelOf = (entry: string): string => { const { name, environment: id } = nameOfEntry(entry); return id === undefined ? name : `${name} for ${environments.get(id) ?? id}`; };
  if (names.length === 0 && needs.length === 0) {
    say('No secrets yet. Add one with hoike-runner secrets set <name>, as in hoike-runner secrets set owner_password.');
    return 0;
  }
  const fromEnv = new Set(Object.keys(env).filter((k) => k.startsWith(ENV_PREFIX) && (env[k] ?? '') !== '').map((k) => k.slice(ENV_PREFIX.length).toLowerCase()));
  let file: Record<string, FileEntry> = {};
  const where = secretsFileOf(env);
  try { if (where !== undefined) file = readFileOf(where.path); } catch { /* loadSecrets read it a moment ago */ }
  const holder = (n: string): string => { const e = file[n]; return fromEnv.has(n) ? '(environment)' : isStored(e) ? `(${HOLDERS[e.store]})` : '(file)'; };
  const width = Math.max(0, ...names.map((n) => labelOf(n).length));
  const hw = Math.max(0, ...names.map((n) => holder(n).length));
  for (const n of names) {
    const { name, environment } = nameOfEntry(n);
    const who = whoNeeds(environment === undefined ? needs : needs.filter((r) => r.environment?.id === environment), name);
    say(`${labelOf(n).padEnd(width)}  ${holder(n).padEnd(hw)}  ${sitesOf(store.get(n)!)}${forProducts(store.get(n)!, deps)}${who !== '' ? `  needed by ${who}` : ''}`.trimEnd());
  }
  for (const line of missingSecrets(needs, store)) say(line);
  return 0;
}

/** Which one holds a value, in `list`. */
const HOLDERS: Record<StoreKind, string> = { keychain: 'Keychain', 'credential-manager': 'Credential Manager', 'secret-service': 'Secret Service' };

/** Where a secret is typed, in words. */
const sitesOf = (s: NamedSecret): string =>
  s.origins !== undefined ? `only on ${s.origins.join(', ')}` : `on your app’s own sites${s.sites !== undefined ? ` and ${s.sites.join(', ')}` : ''}`;

/** Which products' jobs may use it, in words: said once this computer was set up for a product. */
const forProducts = (s: NamedSecret, deps: SecretsCommandDeps): string =>
  s.products !== undefined ? `, for ${productKeys(s.products, deps).join(', ')} only` : (deps.products?.() ?? []).length > 0 ? ', for every product on this computer' : '';

const whoNeeds = (needs: readonly SignInNeed[], name: string): string =>
  [...new Set(needs.filter((r) => r.names.includes(name)).map((r) => `${r.roleName} (${r.product})`))].join(', ');

/**
 * One line for each name a role needs and the runner doesn't have, saying who needs it and how to add it. Names only. When some of the environments that need it have a value of
 * their own and there is none for any environment, one line for each that has none.
 */
export function missingSecrets(needs: readonly SignInNeed[], store: Pick<SecretStore, 'names'>): string[] {
  const have = new Set(store.names());
  return [...new Set(needs.flatMap((r) => r.names))].sort().flatMap((n) => {
    if (have.has(n)) return [];
    const needing = needs.filter((r) => r.names.includes(n));
    const lacking = needing.filter((r) => r.environment === undefined || !have.has(entryOf(n, r.environment.id)));
    if (lacking.length === needing.length) return [`Missing: ${n}, needed by ${whoNeeds(needing, n)}. ${setHint(n)}`];
    const each = new Map(lacking.flatMap((r) => (r.environment !== undefined ? [[r.environment.id, r.environment] as const] : [])));
    return [...each.values()].map((e) => `Missing: ${n} for ${e.name}, needed by ${whoNeeds(lacking.filter((r) => r.environment?.id === e.id), n)}. ${setHint(n, e)}`);
  });
}

/**
 * At start: asks Hoʻike what the roles need and says each name this runner lacks. Says nothing when Hoʻike can't answer: the runner starts all the same. Answers what Hoʻike said,
 * or undefined.
 */
export async function warnMissingSecrets(client: { signInNames?: () => Promise<readonly SignInNeed[]> }, store: Pick<SecretStore, 'names'>, log: (line: string) => void): Promise<readonly SignInNeed[] | undefined> {
  if (client.signInNames === undefined) return undefined;
  let needs: readonly SignInNeed[];
  try { needs = await client.signInNames(); } catch { return undefined; }
  for (const line of missingSecrets(needs, store)) log(line);
  return needs;
}

/**
 * The saved sessions of `product`'s roles that its Hoʻike no longer lists (retired, or no longer signing in) are deleted (PW1). Only that product's: one runner serves several,
 * each asking its own Hoʻike, which says nothing of the others' roles. Hoʻike names a role's product by key and a session names it by id, so both are given. Without the id
 * (a product set up before it was kept), nothing is deleted.
 */
export function dropRetiredSessions(sessions: SavedSessions | undefined, product: { id: string; key: string } | undefined, needs: readonly SignInNeed[] | undefined, log: (line: string) => void): void {
  if (sessions === undefined || product === undefined || needs === undefined) return;
  const n = sessions.keepRoles(product.id, new Set(needs.filter((r) => r.product === product.key).map((r) => r.role)));
  if (n > 0) log(`Deleted ${String(n)} saved sign-in${n === 1 ? '' : 's'} of roles that no longer sign in here.`);
}

/**
 * Reads a line at the terminal without showing it. Ctrl+C or Ctrl+D: undefined. Backspace takes back a character. The prompt goes to stderr, so nothing of this is in stdout.
 */
export function askHidden(prompt: string, input: NodeJS.ReadStream = process.stdin, output: NodeJS.WriteStream = process.stderr): Promise<string | undefined> {
  return askLine(prompt, false, input, output);
}

/** The same, showing what is typed: for an answer that is no secret. */
export function askShown(prompt: string, input: NodeJS.ReadStream = process.stdin, output: NodeJS.WriteStream = process.stderr): Promise<string | undefined> {
  return askLine(prompt, true, input, output);
}

function askLine(prompt: string, echo: boolean, input: NodeJS.ReadStream, output: NodeJS.WriteStream): Promise<string | undefined> {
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
        if (ch === '\u007f' || ch === '\b') {
          if (echo && typed !== '') output.write('\b \b');
          typed = typed.slice(0, -1);
          continue;
        }
        if (ch >= ' ') {
          typed += ch;
          if (echo) output.write(ch);
        }
      }
    };
    input.on('data', onData);
  });
}
