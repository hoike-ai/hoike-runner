import { dirname } from 'node:path';
import { harmless } from '../core/printable.js';
import { originOf } from '../contract/parts.js';
import { confirmLine } from '../session/sign-in.js';
import type { OwnSessions, SignInNeed } from '../contract/transport.js';
import { savedSessionsOf, type SavedSessions } from './saved-sessions.js';
import { changeSecretsFile, checkFolder, readSecretsFile } from './secrets-file.js';
import { STORE_NAMES, SecureStoreError, secureStoreFor, storeOf, type SecureStore, type StoreKind } from './secure-store.js';
import { readValuesFile } from './values-file.js';
import { ENV_PREFIX, ENV_SITES, SECRET_NAME, SecretsError, acceptedFor, confirmedOf, entryOf, isStored, loadSecrets, nameOfEntry, placesOf, secretStoreOf, secretsFileOf, siteOf, type FileEntry, type NamedSecret, type SecretStore } from './store.js';

export { secretsFileOf } from './store.js';

// `hoike-runner secrets set --role <role>`, `secrets set <name>`, `secrets confirm` and `secrets list`. The person types a test password at a prompt that does not show it, and
// the runner keeps it in its secrets file, mode 600. Only names are ever said: by this command, by `list`, and by the runner when it starts. It takes no value from a pipe or the
// command line, so a value never sits in a transcript, in shell history or in a process list.
// `secrets set --from-file <path>` is the one an agent may run: it reads the test accounts' values from a file on this computer (`values-file.ts`), for Local and Test environments only,
// each kept for that environment alone. It confirms no site: a value read so is typed on the sites Hoʻike accepts there, and on another once a person confirmed it. Where Admins approve what
// agents change, it asks yes or no at the terminal first. That is a prompt, not a control: a program that runs as the person can answer it, as it could write the runner's own files.
// Before it takes a value it shows every site the value may be typed on (the app's addresses as they are now, and the sites the saved sign-in steps go to) and asks. The value is
// tied to exactly those (`origins`): when an address or a recipe changes later, by anyone, it is typed on no new site until `secrets confirm` has shown that site and been told yes.
// Where the computer has a secure store (the macOS Keychain, the Windows Credential Manager, the Secret Service), the value goes there and the file says only where (PW1).
// `secrets unset <name>` deletes one, and `secrets clear-sessions` deletes the signed-in sessions the runner keeps; a change to a value or its sites deletes the sessions that used it.

export interface SecretsCommandDeps {
  env: NodeJS.ProcessEnv;
  say: (line: string) => void;
  /** Is a person at a terminal? `set` and `confirm` ask nobody else. */
  interactive: boolean;
  /** Asks at the terminal without echoing what is typed. Undefined: the person stopped (Ctrl+C or Ctrl+D). */
  ask: (prompt: string) => Promise<string | undefined>;
  /** Asks at the terminal, showing what is typed: a yes or no, or a site's address. Undefined: the person stopped. */
  confirm: (prompt: string) => Promise<string | undefined>;
  /**
   * What the roles need, from Hoʻike, when a key for it is here. With a product's key: that product's, and it throws when Hoʻike can't say. With none: every product's, leaving out
   * the ones whose Hoʻike can't say (`list` then says names only).
   */
  needs?: (product?: string) => Promise<readonly SignInNeed[]>;
  /** Which system's secure store to use. Default: this one. A seam for tests. */
  platform?: NodeJS.Platform;
  /** The products setup signed this computer in for: the key a person names, the id jobs name (absent in a record written before it was kept), and the app's address as setup recorded it. */
  products?: () => ReadonlyArray<{ key: string; id?: string | undefined; app?: string | undefined }>;
}

const PICKED_UP = 'A running runner picks this up by itself.';
const NOTHING_SAVED = 'Nothing was saved.';
const NOTHING_CHANGED = 'Nothing was changed.';

const USAGE = `usage: hoike-runner secrets set --role <role> --product <key> [--environment <name>]   every value a role signs in with
       hoike-runner secrets set <name> [--product <key>]... [--environment <name>]     one value
       hoike-runner secrets set --product <key> --from-file <path> [--environment <name>]   every role's values, from a file, for Local and Test environments
       hoike-runner secrets confirm --role <role> --product <key> [--environment <name>]   a role's new sites, after an address or its sign-in changed
       hoike-runner secrets confirm <name>...                                          the same, for values by name
       hoike-runner secrets unset <name> [--environment <name>] | secrets list | secrets clear-sessions

The file of --from-file has one KEY=value a line, as a .env file does. The key is the value's name in capitals: a sign-in that types {{secret.leader_password}} reads LEADER_PASSWORD.
Lines that start with # and other keys are passed over, and quotes around a value are taken off. The file is only read, no value is shown or sent anywhere, and Production is refused.`;
type Named = { id: string; name: string };
type Product = ReturnType<NonNullable<SecretsCommandDeps['products']>>[number];
const PLAIN = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/;
/** An environment as a command line takes it: its name, or its id when the name isn't one plain word. */
const inCommand = (e: Named): string => (PLAIN.test(e.name) ? e.name : e.id);
/** The line that deletes a value of one environment. `unset` takes no `--product`, so the environment is named only when no other of `needs`, every product's, answers to that name. */
const unsetLine = (name: string, e: Named, needs: readonly SignInNeed[]): string =>
  `hoike-runner secrets unset ${name} --environment ${environmentsCalled(e.name, needs).length === 1 ? inCommand(e) : e.id}`;
const inEnvironment = (e: Named | undefined): string => (e !== undefined ? ` --environment ${inCommand(e)}` : '');
/** The line that saves what a role signs in with. */
const setLine = (r: SignInNeed, environment?: Named): string => confirmLine(r.role, r.product).replace('secrets confirm', 'secrets set') + inEnvironment(environment);

/** 0 done, 2 asked wrongly, 78 something to fix first (the file, or Hoʻike not answering), 1 the person said no or the value was refused. */
export async function runSecretsCommand(argv: readonly string[], deps: SecretsCommandDeps): Promise<number> {
  const [sub, ...rest] = argv;
  if (rest.includes('--help') || rest.includes('-h')) { deps.say(USAGE); return 0; }
  if (sub === 'set' && rest.includes('--from-file')) return setFromFile(rest, deps);
  if (sub === 'set') return set(rest, deps);
  if (sub === 'confirm') return confirmSites(rest, deps);
  if (sub === 'list' && rest.length === 0) return list(deps);
  if (sub === 'unset' && (rest.length === 1 || (rest.length === 3 && rest[1] === '--environment'))) return unset(rest[0]!, rest[2], deps);
  if (sub === 'clear-sessions' && rest.length === 0) return clearSessions(deps);
  deps.say(USAGE);
  return sub === undefined || sub === '--help' || sub === '-h' ? 0 : 2;
}

interface Asked { names: string[]; role?: string; products: string[]; environment?: string; fromFile?: string }

/**
 * The names, then `--role`, `--product <key>` and one `--environment <name>`. A string: why it is none of that, never repeating what was there (it could be a value). There is no
 * option for a site: a line with one in it may come from somebody who chose the site, so the command shows the sites itself and asks.
 */
function askedIn(args: readonly string[]): Asked | string {
  const out: Asked = { names: [], products: [] };
  let i = 0;
  for (; i < args.length && !args[i]!.startsWith('--'); i++) out.names.push(args[i]!);
  for (; i < args.length; i += 2) {
    const [flag, v] = [args[i], args[i + 1]];
    if (flag === '--site') return 'There is no --site any more: this shows every site itself, and asks before a value may be typed there. Run it again without --site.';
    if (v === undefined || v.trim() === '') return USAGE;
    if (flag === '--environment' && out.environment === undefined) out.environment = v;
    else if (flag === '--role' && out.role === undefined) out.role = v;
    else if (flag === '--from-file' && out.fromFile === undefined) out.fromFile = v;
    else if (flag === '--product' && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,199}$/.test(v)) { if (!out.products.includes(v)) out.products.push(v); } else return USAGE;
  }
  return out;
}

type NamedOf = Named & { product: string };
const environmentsOf = (needs: readonly SignInNeed[]): NamedOf[] =>
  [...new Map(needs.flatMap((r) => (r.environment !== undefined ? [[r.environment.id, { ...r.environment, product: r.product }] as const] : []))).values()];
const environmentsCalled = (asked: string, needs: readonly SignInNeed[]): NamedOf[] => environmentsOf(needs).filter((e) => e.id === asked || e.name === asked);

/**
 * The environment called `asked` (its name or id) and its product, as Hoʻike names them with what the roles need. Undefined, with what was said, when it names none like that or
 * more than one: a value is never kept for an environment that was guessed.
 */
function environmentIn(asked: string, needs: readonly SignInNeed[], deps: SecretsCommandDeps): NamedOf | undefined {
  const all = environmentsOf(needs);
  const found = environmentsCalled(asked, needs);
  if (found.length === 1) return found[0];
  deps.say(found.length > 1 ? `${found.map((e) => e.product).join(' and ')} each have an environment ${asked}. Say which with --product. ${NOTHING_CHANGED}`
    : `${asked.slice(0, 100)} is not an environment Hoʻike names for the roles that sign in here${all.length > 0 ? ` (${all.map((e) => e.name).join(', ')})` : ''}. ${NOTHING_CHANGED}`);
  return undefined;
}

/** What the roles need, or nothing when Hoʻike can't say. */
const neededBy = async (deps: SecretsCommandDeps): Promise<readonly SignInNeed[]> => deps.needs?.().catch((): readonly SignInNeed[] => []) ?? [];

/** The products of this computer named with `--product` (by key or id), else all of them. Undefined, with what was said, when a name is none of them. */
function productsFor(named: readonly string[], deps: SecretsCommandDeps): Product[] | undefined {
  const here = deps.products?.() ?? [];
  const is = (p: Product, k: string): boolean => p.key === k || p.id === k;
  const unknown = named.filter((k) => !here.some((p) => is(p, k)));
  if (unknown.length > 0) {
    deps.say(`${unknown.join(', ')} ${unknown.length === 1 ? 'is not a product' : 'are not products'} this computer was set up for${here.length > 0 ? ` (${here.map((p) => p.key).join(', ')})` : ''}. ${NOTHING_SAVED}`);
    return undefined;
  }
  return named.length > 0 ? here.filter((p) => named.some((k) => is(p, k))) : [...here];
}

/** The ids a secret of these products is kept to. An empty list: one is not known by id here (a setup from before ids were kept), and the secret is for every product. */
function idsOf(products: readonly Product[], deps: SecretsCommandDeps): string[] {
  const old = products.filter((p) => p.id === undefined).map((p) => p.key);
  if (old.length > 0) deps.say(`Run hoike-runner setup again for ${old.join(', ')} to keep secrets to that product: until then, they are for every product on this computer.`);
  return old.length > 0 ? [] : products.map((p) => p.id!);
}

/** A site, and what it is, in words: an environment's main address, another address of it with who added that, or a site of a role's sign-in. */
type Sites = Map<string, Set<string>>;
const day = (at: number): string => new Date(at).toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric' });
/** Never "your app": an agent may have added it. */
const otherAddress = ({ added }: SignInNeed['addresses'][number], environment = 'your app'): string =>
  `another address of ${environment}${added !== undefined ? `, added by ${added.by === 'agent' ? 'an agent' : 'a person'} on ${day(added.at)}` : ''}`;
const addSite = (to: Sites, site: string, from: string): void => { to.set(site, (to.get(site) ?? new Set()).add(from)); };
function sitesOfNeeds(needs: readonly SignInNeed[], to: Sites = new Map()): Sites {
  for (const r of needs) {
    for (const a of r.addresses) addSite(to, a.site, a.main ? `your app${r.environment !== undefined ? ` (${r.environment.name})` : ''}` : otherAddress(a, r.environment?.name));
    for (const s of r.sites) addSite(to, s, `sign-in site from ${r.roleName}’s saved steps`);
  }
  return to;
}

/** What a command is about: the names, who needs them, and the sites they are typed on. */
interface Plan {
  asked: Asked;
  products: Product[];
  names: string[];
  /** The roles' rows it covers; with `--role`, that role's. */
  needs: readonly SignInNeed[];
  environment?: (Named & { product: string }) | undefined;
  sites: Sites;
}

/** Works out the plan, or says why there is none and answers the exit code. Nothing is asked and nothing is changed here. */
async function planFor(args: readonly string[], sub: 'set' | 'confirm', deps: SecretsCommandDeps): Promise<Plan | number> {
  const { say } = deps;
  const asked = askedIn(args);
  const one = typeof asked !== 'string' && (asked.role !== undefined ? asked.names.length === 0 : sub === 'set' ? asked.names.length === 1 : asked.names.length > 0);
  // More words than names: one of them may be a value.
  const words = args.findIndex((a) => a.startsWith('--')) === -1 ? args.length : args.findIndex((a) => a.startsWith('--'));
  if (!deps.interactive || (sub === 'set' && (words > 1 || (typeof asked !== 'string' && asked.role !== undefined && words > 0)))) {
    say(sub === 'set' ? 'hoike-runner secrets set asks for the value at a prompt that doesn’t show it. Run it in a terminal and type the value there: it never takes one from a pipe or the command line.'
      : 'hoike-runner secrets confirm asks a person. Run it in a terminal and answer there.');
    return 2;
  }
  if (typeof asked === 'string') { say(asked); return 2; }
  if (!one) { say(USAGE); return 2; }
  const wrong = asked.names.find((n) => !SECRET_NAME.test(n));
  if (wrong !== undefined) {
    say(`"${wrong.slice(0, 60)}" is not a secret name: use lower-case letters, digits and _, starting with a letter, as in admin_password.`);
    return 2;
  }
  let products = productsFor(asked.products, deps);
  if (products === undefined) return 2;
  if (asked.role !== undefined && products.length !== 1) {
    say(products.length === 0 ? `This computer isn’t set up for a product yet. Run hoike-runner setup first. ${NOTHING_SAVED}` : `Say which product with --product: ${products.map((p) => p.key).join(', ')}. ${NOTHING_SAVED}`);
    return 2;
  }
  // Without Hoʻike's answer nobody could be shown the sites, or told that one is missing.
  let needs: SignInNeed[] = [];
  try {
    if (products.length === 0) needs = [...await deps.needs?.() ?? []];
    else for (const p of products) needs.push(...(await deps.needs?.(p.key) ?? []).filter((r) => r.product === p.key));
  } catch {
    say(`Hoʻike didn’t answer, so the sites these values would be typed on aren’t known. ${NOTHING_SAVED} Try again.`);
    return 78;
  }
  const environment = asked.environment !== undefined ? environmentIn(asked.environment, needs, deps) : undefined;
  if (asked.environment !== undefined && environment === undefined) return 2;
  if (environment !== undefined) {
    products = products.filter((p) => p.key === environment.product);
    needs = needs.filter((r) => r.environment?.id === environment.id);
  }
  if (asked.role !== undefined) {
    const its = needs.filter((r) => r.role === asked.role);
    if (its.length === 0) {
      const roles = [...new Set(needs.map((r) => r.role))];
      say(`${products[0]!.key} has no saved sign-in steps for a role ${asked.role.slice(0, 100)}${roles.length > 0 ? ` (it has them for ${roles.join(', ')})` : ''}. Ask your agent to record and save them, then run this again. ${NOTHING_SAVED}`);
      return 1;
    }
    const names = [...new Set(its.flatMap((r) => r.names))];
    if (names.length === 0) {
      say(`A person signs in as ${its[0]!.roleName} themselves, so there is no value to save for it. ${NOTHING_SAVED}`);
      return 1;
    }
    return { asked, products, names, needs: its, environment, sites: sitesOfNeeds(its) };
  }
  // A value by name: the sites of every role that signs in with it, else the app's own addresses. The person may add others at the prompt.
  const its = needs.filter((r) => asked.names.some((n) => r.names.includes(n)));
  const sites = sitesOfNeeds(its.length > 0 ? its : needs.map((r) => ({ ...r, sites: [] })));
  if (sites.size === 0) for (const p of products) { const at = p.app !== undefined ? originOf(p.app) : undefined; if (at !== undefined) addSite(sites, at, 'your app'); }
  return { asked, products, names: asked.names, needs: its, environment, sites };
}

const linesOf = (sites: Sites): string[] => [...sites].map(([site, from]) => `  ${site}  ${[...from].join('; ')}`);

/** Asks for sites Hoʻike can't name, one at a time, until none is given. False: the person stopped, or gave none that could be read. */
async function askOthers(sites: Sites, deps: SecretsCommandDeps): Promise<boolean> {
  for (let wrong = 0; wrong < 3;) {
    const typed = await deps.confirm(sites.size === 0 ? 'Your app’s address, such as http://localhost:3000: ' : 'Another site it goes to, such as a separate sign-in page? Its address, or Enter for none: ');
    if (typed === undefined) return false;
    if (typed.trim() === '') return sites.size > 0;
    const site = siteOf(typed.trim());
    if (site === undefined) { deps.say('Give a site as https://login.example.com: an address with no path.'); wrong++; continue; }
    addSite(sites, site, 'typed by you');
  }
  return false;
}

/** Hoʻike's words for a role and an environment are shown as they are, but for anything that would move the terminal's cursor. */
// eslint-disable-next-line no-control-regex
const plain = (text: string): string => text.replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/g, '');

/** Shows the sites and asks once about all of them. */
async function agreed(intro: string, sites: Sites, question: string, deps: SecretsCommandDeps): Promise<boolean> {
  deps.say(plain(intro));
  for (const line of linesOf(sites)) deps.say(plain(line));
  deps.say('Check that each one is your own app or your own sign-in page. If you don’t know one, open it yourself first.');
  return /^y(es)?$/i.test((await deps.confirm(`${question} [y/N] `))?.trim() ?? '');
}

async function set(args: readonly string[], deps: SecretsCommandDeps): Promise<number> {
  const { say } = deps;
  const plan = await planFor(args, 'set', deps);
  if (typeof plan === 'number') return plan;
  const { asked, names, environment, sites } = plan;
  const byRole = asked.role !== undefined;
  // What each is kept under, and what a person reads.
  const labelOf = (bare: string): string => (environment !== undefined ? `${bare} for ${environment.name}` : bare);
  // A secret is for the products this computer was set up for (or those named): a job for another product finds no secret of this name. An environment is one product's.
  const products = idsOf(plan.products, deps);
  const forWhom = environment !== undefined ? ` For the environment ${environment.name} only.` : products.length > 0 ? ` For ${productKeys(products, deps).join(', ')} only.` : '';
  const where = secretsFileOf(deps.env);
  if (where === undefined) { say('There is nowhere to keep it: set HOME, or HOIKE_SECRETS_FILE to the file to use.'); return 78; }
  // Read before asking, so a file that can't be used costs nobody their typing.
  let all: Record<string, FileEntry>;
  try {
    if (!where.ownFolder) checkFolder(dirname(where.path));
    all = readSecretsFile(where.path);
  } catch (err) { say(err instanceof SecretsError ? err.message : 'The secrets file could not be read.'); return 78; }
  if (!byRole && !await askOthers(sites, deps)) { say(NOTHING_SAVED); return 1; }
  const several = names.length > 1;
  const intro = byRole ? `${plan.needs[0]!.roleName} signs in to ${plan.products[0]!.key} with ${names.join(', ')}, on:` : `${labelOf(names[0]!)} would go to:`;
  if (!await agreed(intro, sites, several ? 'Type these values there, and nowhere else?' : 'Type it there, and nowhere else?', deps)) {
    say(`${NOTHING_SAVED} A value is kept only with every site it is needed on. If a site is wrong, correct it in Hoʻike (the environment’s Settings tab, or the role’s sign-in steps), then run this again.`);
    return 1;
  }
  // Every value is asked for before any is kept. In a role's set, Enter keeps the one that is there.
  const typed = new Map<string, string | undefined>();
  for (const bare of names) {
    const there = byRole && all[entryOf(bare, environment?.id)] !== undefined;
    const value = await deps.ask(`${labelOf(bare)} (not shown${there ? '; Enter keeps the one saved' : ''}): `);
    if (value === undefined) { say(NOTHING_SAVED); return 1; }
    if (value === '' && there) { typed.set(bare, undefined); continue; }
    if (await deps.ask('Type it again: ') !== value) { say('The two values didn’t match. Nothing was saved; run it again.'); return 1; }
    try { secretStoreOf({ [bare]: value }); } catch (err) { say(`${(err as SecretsError).message} ${NOTHING_SAVED}`); return 1; }
    typed.set(bare, value);
  }
  const origins = [...sites.keys()];
  const saved: string[] = [];
  const places = new Set<string>();
  try {
    for (const [bare, value] of typed) {
      const { at, fellBack } = keep(where, entryOf(bare, environment?.id), value, products, origins, deps);
      if (fellBack !== undefined) say(fellBack);
      saved.push(labelOf(bare));
      places.add(at);
    }
  } catch (err) {
    say(`${err instanceof SecretsError ? err.message : 'The secrets file could not be written.'} ${saved.length > 0 ? `Only ${saved.join(', ')} was saved. Run it again.` : NOTHING_SAVED}`);
    return err instanceof SecretsError ? 1 : 78;
  } finally {
    // A new value or new sites: the sessions signed in before are not trusted again.
    if (saved.length > 0) savedSessionsOf(deps.env)?.dropNaming(names);
  }
  say(`Saved ${saved.join(', ')} in ${[...places].join(' and ')}. ${several ? 'They may' : 'It may'} be typed on ${origins.join(', ')}, and nowhere else.${forWhom} ${PICKED_UP}`);
  // An environment's own value comes before the one just saved for all of them.
  const own = new Map(environment !== undefined ? [] : plan.needs.flatMap((r) => (r.environment === undefined ? [] : names.filter((n) => all[entryOf(n, r.environment!.id)] !== undefined).map((n) => [entryOf(n, r.environment!.id), { name: n, environment: r.environment! }] as const))));
  const everyones = own.size > 0 ? await neededBy(deps) : [];
  for (const o of own.values()) say(`${plain(o.environment.name)} keeps a value of its own for ${o.name}, and goes on using it. To use the new one there too: ${unsetLine(o.name, o.environment, everyones)}`);
  return 0;
}

/** `secrets set --from-file`: the values of every role that signs in on the product's Local and Test environments, or on the one named, read from a file. All of them are judged before any is kept. */
async function setFromFile(args: readonly string[], deps: SecretsCommandDeps): Promise<number> {
  const { say } = deps;
  const asked = askedIn(args);
  if (typeof asked === 'string' || asked.fromFile === undefined || asked.names.length > 0 || asked.role !== undefined || asked.products.length !== 1) {
    say(`--from-file takes the values of every role of one product: hoike-runner secrets set --product <key> --from-file <path>. ${NOTHING_SAVED}`);
    return 2;
  }
  const products = productsFor(asked.products, deps);
  if (products === undefined) return 2;
  const [product] = products as [Product];
  let needs: SignInNeed[];
  try { needs = (await deps.needs?.(product.key) ?? []).filter((r) => r.product === product.key && r.names.length > 0); } catch {
    say(`Hoʻike didn’t answer, so what the roles sign in with isn’t known. ${NOTHING_SAVED} Try again.`);
    return 78;
  }
  if (needs.length === 0) { say(`No role of ${product.key} has saved sign-in steps that name a value. Save them first (save_sign_in_recipe), then run this again. ${NOTHING_SAVED}`); return 1; }
  const named = asked.environment !== undefined ? environmentIn(asked.environment, needs, deps) : undefined;
  if (asked.environment !== undefined && named === undefined) return 2;
  const those = needs.filter((r) => named === undefined || r.environment?.id === named.id);
  const open = those.filter((r) => r.environment?.production === false);
  const production = new Map(those.flatMap((r) => (r.environment?.production === true ? [[r.environment.id, plain(r.environment.name)] as const] : [])));
  if (open.length === 0) {
    say(`${[...production.values()].join(' and ')} ${production.size === 1 ? 'is' : 'are'} Production, so a person types its values themselves: ${setLine(those[0]!, those[0]!.environment)}. ${NOTHING_SAVED}`);
    return 2;
  }
  if (needs.some((r) => r.agentChangesWait === true)) {
    if (!deps.interactive) { say(`The Admins of ${product.key} approve what agents change, so this asks first: a person runs it in a terminal and answers the prompt. ${NOTHING_SAVED}`); return 2; }
    const where = [...new Set(open.map((r) => plain(r.environment!.name)))].join(' and ');
    if (!/^y(es)?$/i.test((await deps.confirm(`Save the values of ${product.key}’s test accounts on ${where} from this file? [y/N] `))?.trim() ?? '')) { say(NOTHING_SAVED); return 1; }
  }
  const where = secretsFileOf(deps.env);
  if (where === undefined) { say('There is nowhere to keep them: set HOME, or HOIKE_SECRETS_FILE to the file to use.'); return 78; }
  const names = [...new Set(open.flatMap((r) => r.names))].sort();
  let values: Map<string, string>;
  let had: Record<string, FileEntry>;
  try {
    if (!where.ownFolder) checkFolder(dirname(where.path));
    had = readSecretsFile(where.path);
    values = readValuesFile(asked.fromFile, names);
  } catch (err) { say(`${err instanceof SecretsError ? err.message : 'The file could not be read.'} ${NOTHING_SAVED}`); return 1; }
  const missing = names.filter((n) => !values.has(n));
  const missingLine = `Not in the file: ${missing.map((n) => `${n} (${n.toUpperCase()})`).join(', ')}.`;
  if (values.size === 0) { say(`${missingLine} ${NOTHING_SAVED}`); return 1; }

  const ids = idsOf(products, deps);
  const saved = new Map<string, { environment: Named; names: Set<string> }>();
  const places = new Set<string>();
  const fellBack = new Set<string>();
  /** What was saved, each environment's names together: all of it, or only what replaced a value (or didn't). */
  const savedWords = (replaced?: boolean): string => [...saved.values()].flatMap((s) => {
    const its = [...s.names].filter((n) => replaced === undefined || (had[entryOf(n, s.environment.id)] !== undefined) === replaced);
    return its.length > 0 ? [`${its.join(', ')} for ${plain(s.environment.name)}`] : [];
  }).join('; ');
  try {
    for (const { environment, names: its } of open) {
      for (const name of its) {
        const value = values.get(name);
        const at = saved.get(environment!.id) ?? { environment: environment!, names: new Set<string>() };
        if (value === undefined || at.names.has(name)) continue;
        const kept = keep(where, entryOf(name, environment!.id), value, ids, undefined, deps);
        places.add(kept.at);
        if (kept.fellBack !== undefined) fellBack.add(kept.fellBack);
        at.names.add(name);
        saved.set(environment!.id, at);
      }
    }
  } catch (err) {
    say(`${err instanceof SecretsError ? err.message : 'The secrets file could not be written.'} ${saved.size > 0 ? `Only ${savedWords()} was saved. Run it again.` : NOTHING_SAVED}`);
    return err instanceof SecretsError ? 1 : 78;
  } finally {
    if (saved.size > 0) savedSessionsOf(deps.env)?.dropNaming([...values.keys()]);
  }
  for (const line of fellBack) say(line);
  const [fresh, replaced] = [savedWords(false), savedWords(true)];
  say(`${[...(fresh !== '' ? [`Saved ${fresh}`] : []), ...(replaced !== '' ? [`Replaced ${replaced}`] : [])].join('. ')}, in ${[...places].join(' and ')}. The file was only read. ${PICKED_UP}`);
  if (missing.length > 0) say(missingLine);
  if (production.size > 0) say(`${[...production.values()].join(' and ')} ${production.size === 1 ? 'is' : 'are'} Production, so nothing was saved for it: a person types those values themselves.`);
  say(`To undo, run the line of each value to delete.${replaced !== '' ? ' What a replaced value was before doesn’t come back.' : ''}`);
  const everyones = await neededBy(deps);
  for (const s of saved.values()) for (const n of s.names) say(`  ${unsetLine(n, s.environment, everyones)}`);
  try { for (const line of unconfirmedSites(open, loadSecrets(deps.env))) say(line); } catch { /* the values are saved, and the runner says the same when it starts */ }
  return 0;
}

/** Keeps one value with its sites, in the secure store when there is one that takes it. Without a value: the one that is there, with these sites. Without sites: those confirmed for it before stay. */
function keep(where: { path: string; ownFolder: boolean }, entry: string, value: string, products: readonly string[], origins: undefined, deps: SecretsCommandDeps): { at: string; fellBack?: string };
function keep(where: { path: string; ownFolder: boolean }, entry: string, value: string | undefined, products: readonly string[], origins: readonly string[], deps: SecretsCommandDeps): { at: string; fellBack?: string };
function keep(where: { path: string; ownFolder: boolean }, entry: string, value: string | undefined, products: readonly string[], origins: readonly string[] | undefined, deps: SecretsCommandDeps): { at: string; fellBack?: string } {
  const had = readSecretsFile(where.path)[entry];
  const inStore = (kind: StoreKind): string => `${STORE_NAMES[kind]} (its sites in ${where.path})`;
  if (value === undefined) {
    bindSites(where, entry, origins!);
    if (products.length > 0) keepToProducts(where, entry, products);
    return { at: isStored(had) ? inStore(had.store) : where.path };
  }
  let held: StoreKind | 'file';
  let fellBack: string | undefined;
  try {
    held = setSecret(where, entry, value, secureStoreFor(deps.env, deps.platform), products, origins).held;
  } catch (err) {
    if (!(err instanceof SecureStoreError)) throw err;
    // The store said no (locked, refused): the file, as on a computer with none, and the person is told.
    fellBack = err.message;
    held = setSecret(where, entry, value, undefined, products, origins).held;
  }
  // Kept in a store before and not now, or there under another name: the old copy goes.
  if (isStored(had) && (had.store !== held || had.at !== undefined)) { try { storeOf(had.store, deps.env)?.delete(had.at ?? entry); } catch { /* it stays there, unused */ } }
  return { at: held === 'file' ? where.path : inStore(held), ...(fellBack !== undefined ? { fellBack } : {}) };
}

/** What is known of where an entry of the file may be typed. */
const placesIn = (e: FileEntry | undefined): ReturnType<typeof placesOf> => (typeof e === 'object' ? placesOf(e) : {});
const isConfirmed = (e: FileEntry | undefined, site: string): boolean => confirmedOf(placesIn(e)).includes(site);

/** `secrets confirm`: shows the sites a saved value is needed on and isn't confirmed for, and on a yes adds them. It asks for no value and shows none. */
async function confirmSites(args: readonly string[], deps: SecretsCommandDeps): Promise<number> {
  const { say } = deps;
  const plan = await planFor(args, 'confirm', deps);
  if (typeof plan === 'number') return plan;
  const { asked, names, environment } = plan;
  const where = secretsFileOf(deps.env);
  let all: Record<string, FileEntry> = {};
  try { if (where !== undefined) all = readSecretsFile(where.path); } catch (err) { say(err instanceof SecretsError ? err.message : 'The secrets file could not be read.'); return 78; }
  const fromEnv = names.filter((n) => (deps.env[`${ENV_PREFIX}${n.toUpperCase()}`] ?? '') !== '');
  if (fromEnv.length > 0) { say(`${fromEnv.join(', ')} ${fromEnv.length === 1 ? 'comes' : 'come'} from the environment (${ENV_PREFIX}…). List the sites there too, in ${ENV_SITES}. ${NOTHING_CHANGED}`); return 1; }

  // An environment with a value of its own uses that one; every other uses the plain one.
  const needed = new Map<string, Sites>();
  const entryFor = (bare: string, env: string | undefined): string => { const own = entryOf(bare, env); return all[own] !== undefined ? own : bare; };
  const note = (entry: string, more: Sites): void => { const to = needed.get(entry) ?? new Map<string, Set<string>>(); for (const [s, from] of more) for (const f of from) addSite(to, s, f); needed.set(entry, to); };
  for (const bare of names) {
    const its = plan.needs.filter((r) => r.names.includes(bare));
    for (const r of its) {
      const entry = entryFor(bare, r.environment?.id);
      // What Hoʻike accepts there needs no person.
      const accepted = acceptedFor(entry, placesIn(all[entry]), r.accepted);
      note(entry, new Map([...sitesOfNeeds([r])].filter(([site]) => !accepted.includes(site))));
    }
    if (its.length === 0) note(entryFor(bare, environment?.id), plan.sites);
  }
  const absent = [...needed.keys()].filter((e) => all[e] === undefined).map((e) => nameOfEntry(e).name);
  // Saved for some environments only: without --environment the others need a value too, so say which have one and how to confirm for one of them.
  const partly = where === undefined ? undefined : [...new Set(absent)].flatMap((bare) => {
    const envs = [...new Map(plan.needs.filter((r) => r.names.includes(bare) && r.environment !== undefined).map((r) => [r.environment!.id, r.environment!] as const)).values()];
    const saved = envs.filter((e) => all[entryOf(bare, e.id)] !== undefined);
    const missing = envs.filter((e) => all[entryOf(bare, e.id)] === undefined);
    return saved.length > 0 && missing.length > 0 ? [{ bare, saved, missing }] : [];
  })[0];
  if (partly !== undefined) {
    const { bare, saved, missing } = partly;
    const names = (es: readonly Named[]): string => es.map((e) => e.name).join(', ');
    const confirmOne = asked.role !== undefined ? confirmLine(asked.role, plan.products[0]?.key ?? plan.needs[0]!.product) : `hoike-runner secrets confirm ${bare}`;
    say(`${bare} is saved on this computer for ${names(saved)} only, not for ${names(missing)}. To confirm it for ${saved[0]!.name}: ${confirmOne}${inEnvironment(saved[0])}. To use it in ${names(missing)} too, save it there first: hoike-runner secrets set ${bare}${inEnvironment(missing[0])}`);
    return 1;
  }
  if (where === undefined || absent.length > 0) {
    say(`${[...new Set(absent)].join(', ') || 'Nothing'} is not saved on this computer. Save ${asked.role !== undefined ? 'what the role signs in with' : 'it'}: ${asked.role !== undefined ? setLine(plan.needs[0]!, environment) : `hoike-runner secrets set ${absent[0] ?? '<name>'}`}`);
    return 1;
  }
  const fresh: Sites = new Map();
  for (const [entry, sites] of needed) for (const [s, from] of sites) if (!isConfirmed(all[entry], s)) for (const f of from) addSite(fresh, s, f);
  if (asked.role === undefined) {
    const others: Sites = new Map(plan.sites);
    if (!await askOthers(others, deps)) { say(NOTHING_CHANGED); return 1; }
    for (const [s, from] of others) {
      if (plan.sites.has(s)) continue;
      for (const [entry] of needed) if (!isConfirmed(all[entry], s)) { for (const f of from) addSite(fresh, s, f); note(entry, new Map([[s, from]])); }
    }
  }
  const who = asked.role !== undefined ? plan.needs[0]!.roleName : names.join(', ');
  if (fresh.size > 0 && !await agreed(`New for ${who}:`, fresh, `Type ${names.join(', ')} there too?`, deps)) { say(NOTHING_CHANGED); return 1; }
  try {
    for (const [entry, sites] of needed) {
      const confirmed = [...new Set([...confirmedOf(placesIn(all[entry])), ...sites.keys()])];
      if (confirmed.length > 0) bindSites(where, entry, confirmed);
    }
  } catch (err) { say(err instanceof SecretsError ? err.message : 'The secrets file could not be written.'); return 78; }
  if (fresh.size > 0) savedSessionsOf(deps.env)?.dropNaming(names);
  say(fresh.size > 0 ? `Confirmed. ${names.join(', ')} may now be typed on ${[...fresh.keys()].join(', ')} too. ${PICKED_UP}` : `Nothing new to confirm for ${who}.`);
  return 0;
}

async function unset(bare: string, named: string | undefined, deps: SecretsCommandDeps): Promise<number> {
  const { say, env } = deps;
  if (!SECRET_NAME.test(bare)) { say(`"${bare.slice(0, 60)}" is not a secret name.`); return 2; }
  const environment = named !== undefined ? environmentIn(named, await neededBy(deps), deps) : undefined;
  if (named !== undefined && environment === undefined) return 2;
  const name = entryOf(bare, environment?.id);
  const label = environment !== undefined ? `${bare} for ${environment.name}` : bare;
  const where = secretsFileOf(env);
  let had: FileEntry | undefined;
  try { had = where !== undefined ? readSecretsFile(where.path)[name] : undefined; } catch (err) { say(err instanceof SecretsError ? err.message : 'The secrets file could not be read.'); return 78; }
  const sessions = savedSessionsOf(env)?.dropNaming([bare]) ?? 0;
  const gone = sessions > 0 ? ` and ${String(sessions)} saved sign-in${sessions === 1 ? '' : 's'} that used it` : '';
  if (had === undefined || where === undefined) {
    const inEnv = (env[`${ENV_PREFIX}${name.toUpperCase()}`] ?? '') !== '';
    say(inEnv ? `${name} comes from ${ENV_PREFIX}${name.toUpperCase()} in the environment: take it out there.${gone !== '' ? ` Deleted${gone}.` : ''}` : `There is no secret named ${label}.${gone !== '' ? ` Deleted${gone}.` : ''}`);
    return inEnv ? 0 : 1;
  }
  try {
    if (isStored(had)) storeOf(had.store, env)?.delete(had.at ?? name);
    changeSecretsFile(where, (all) => { delete all[name]; });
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

/**
 * Puts `value` under `name`, tied to `origins` (without them, to the sites it had), and keeps every other secret. The value is judged as the runner will judge it when it starts. With `secure`, the
 * value goes to that store and the file says only where; else into the file. The file is written whole to a new file of mode 600 and moved into place. Throws `SecretsError`
 * (no value in it) for a value or a file that can't be used, and `SecureStoreError` when the store refused it (the file is then unchanged).
 */
export function setSecret(where: { path: string; ownFolder: boolean }, name: string, value: string, secure?: SecureStore, products?: readonly string[], origins?: readonly string[]): { name: string; path: string; held: StoreKind | 'file' } {
  secretStoreOf({ [name]: value });
  secure?.set(name, value);
  changeSecretsFile(where, (all) => {
    const was = all[name];
    // The sites it had stay, and its products, unless this names them. Named sites take the place of all it had. A person's value is no made account's any more.
    const { sites: old, ...had } = typeof was === 'object' ? placesOf(was) : {};
    const sites = { ...had, ...(origins !== undefined ? { origins } : old !== undefined ? { sites: old } : {}), ...(products !== undefined && products.length > 0 ? { products } : {}) };
    all[name] = secure !== undefined ? { store: secure.kind, ...sites } : Object.keys(sites).length > 0 ? { value, ...sites } : value;
  });
  return { name, path: where.path, held: secure?.kind ?? 'file' };
}

/** Ties the value of `name` to exactly `origins`: it is typed on them and nowhere else. The value is kept as it is. Throws `SecretsError` when there is no such value in the file. */
export function bindSites(where: { path: string; ownFolder: boolean }, name: string, origins: readonly string[]): void {
  changeSecretsFile(where, (all) => {
    const was = all[name];
    if (was === undefined) throw new SecretsError(`There is no secret named ${name} in ${where.path}.`);
    const { sites: _old, ...s }: Exclude<FileEntry, string> = typeof was === 'string' ? { value: was } : was;
    all[name] = { ...s, origins };
  });
}

/** Keeps the secret `name` to the products `ids`; an empty list: for every product. The value and its sites are kept as they are. Throws `SecretsError` when there is none. */
export function keepToProducts(where: { path: string; ownFolder: boolean }, name: string, ids: readonly string[]): void {
  changeSecretsFile(where, (all) => {
    const was = all[name];
    if (was === undefined) throw new SecretsError(`There is no secret named ${name} in ${where.path}.`);
    const s: Exclude<FileEntry, string> = typeof was === 'string' ? { value: was } : was;
    const { products: _old, ...rest } = s;
    const next = { ...rest, ...(ids.length > 0 ? { products: ids } : {}) } as Exclude<FileEntry, string>;
    all[name] = !isStored(next) && Object.keys(next).length === 1 ? next.value : next;
  });
}

/** The keys of product ids, as setup recorded them; an id it has no key for is said as it is. */
const productKeys = (ids: readonly string[], deps: SecretsCommandDeps): string[] => {
  const here = deps.products?.() ?? [];
  return ids.map((id) => here.find((p) => p.id === id)?.key ?? id);
};

async function list(deps: SecretsCommandDeps): Promise<number> {
  const { say, env } = deps;
  let store: SecretStore;
  try { store = loadSecrets(env); } catch (err) { say(err instanceof SecretsError ? err.message : 'The secrets could not be read.'); return 78; }
  const needs = await neededBy(deps);
  const names = store.names();
  const environments = new Map(needs.flatMap((r) => (r.environment !== undefined ? [[r.environment.id, r.environment.name] as const] : [])));
  const labelOf = (entry: string): string => { const { name, environment: id, pending } = nameOfEntry(entry); return id === undefined ? name : `${name} for ${environments.get(id) ?? id}${pending === undefined ? '' : store.get(entry)?.account === pending ? ' (an account being made)' : ' (kept until the new account is confirmed)'}`; };
  if (names.length === 0 && needs.length === 0) {
    say('No secrets yet. Add one with hoike-runner secrets set <name>, as in hoike-runner secrets set owner_password.');
    return 0;
  }
  const fromEnv = new Set(Object.keys(env).filter((k) => k.startsWith(ENV_PREFIX) && (env[k] ?? '') !== '').map((k) => k.slice(ENV_PREFIX.length).toLowerCase()));
  let file: Record<string, FileEntry> = {};
  const where = secretsFileOf(env);
  try { if (where !== undefined) file = readSecretsFile(where.path); } catch { /* loadSecrets read it a moment ago */ }
  const holder = (n: string): string => { const e = file[n]; return fromEnv.has(n) ? '(environment)' : isStored(e) ? `(${HOLDERS[e.store]})` : '(file)'; };
  const width = Math.max(0, ...names.map((n) => labelOf(n).length));
  const hw = Math.max(0, ...names.map((n) => holder(n).length));
  for (const n of names) {
    const { name, environment } = nameOfEntry(n);
    const its = needs.filter((r) => r.names.includes(name) && (environment === undefined || r.environment?.id === environment));
    const who = whoNeeds(its, name);
    const accepted = its.flatMap((r) => acceptedFor(n, store.get(n)!, r.accepted));
    say(`${labelOf(n).padEnd(width)}  ${holder(n).padEnd(hw)}  ${sitesOf(store.get(n)!, accepted)}${forProducts(store.get(n)!, deps)}${who !== '' ? `  needed by ${who}` : ''}`.trimEnd());
  }
  for (const line of [...missingSecrets(needs, store), ...unconfirmedSites(needs, store)]) say(line);
  return 0;
}

/** Which one holds a value, in `list`. */
const HOLDERS: Record<StoreKind, string> = { keychain: 'Keychain', 'credential-manager': 'Credential Manager', 'secret-service': 'Secret Service' };

/** Where a secret is typed, in words: the sites confirmed for it, and the ones Hoʻike accepts where it is needed. */
function sitesOf(s: NamedSecret, accepted: readonly string[]): string {
  const sites = [...new Set([...(s.origins ?? []), ...accepted])];
  return sites.length > 0 ? `only on ${sites.join(', ')}` : 'nowhere yet: no site was confirmed for it';
}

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
    if (lacking.length === needing.length) return [`Missing: ${n}, needed by ${whoNeeds(needing, n)}. Run ${setLine(needing[0]!)}`];
    const each = new Map(lacking.flatMap((r) => (r.environment !== undefined ? [[r.environment.id, r.environment] as const] : [])));
    return [...each.values()].map((e) => {
      const its = lacking.filter((r) => r.environment?.id === e.id);
      return `Missing: ${n} for ${e.name}, needed by ${whoNeeds(its, n)}. Run ${setLine(its[0]!, e)}`;
    });
  });
}

/** One line for each role that can't sign in because a value it needs is saved here and neither confirmed nor accepted for one of its sites: which sites, and the command that asks about them. */
export function unconfirmedSites(needs: readonly SignInNeed[], store: Pick<SecretStore, 'get'>): string[] {
  const roles = new Map<string, { of: SignInNeed; sites: Set<string> }>();
  for (const r of needs) {
    const held = r.names.flatMap((n): Array<readonly string[]> => {
      const entry = [...(r.environment !== undefined ? [entryOf(n, r.environment.id)] : []), n].find((e) => store.get(e) !== undefined);
      if (entry === undefined) return [];
      const s = store.get(entry)!;
      const accepted = acceptedFor(entry, s, r.accepted);
      return [accepted.length > 0 ? [...confirmedOf(s), ...accepted] : s.origins ?? []];
    });
    const not = [...new Set([...r.addresses.map((a) => a.site), ...r.sites])].filter((site) => held.some((its) => !its.includes(site)));
    if (not.length === 0) continue;
    const at = roles.get(`${r.product}\n${r.role}`) ?? { of: r, sites: new Set<string>() };
    for (const s of not) at.sites.add(s);
    roles.set(`${r.product}\n${r.role}`, at);
  }
  return [...roles.values()].map(({ of, sites }) => `Not confirmed: ${of.roleName} (${of.product}) can’t sign in on ${[...sites].join(', ')} until you say those sites are yours. Run ${confirmLine(of.role, of.product)}`);
}

/**
 * At start: asks Hoʻike what the roles need, and says each name this runner lacks and each site that isn't confirmed. Says nothing when Hoʻike can't answer: the runner starts all the same. Answers what Hoʻike said,
 * or undefined.
 */
export async function warnMissingSecrets(client: { signInNames?: () => Promise<readonly SignInNeed[]> }, store: Pick<SecretStore, 'names' | 'get'>, log: (line: string) => void): Promise<readonly SignInNeed[] | undefined> {
  if (client.signInNames === undefined) return undefined;
  let needs: readonly SignInNeed[];
  try { needs = await client.signInNames(); } catch { return undefined; }
  for (const line of [...missingSecrets(needs, store), ...unconfirmedSites(needs, store)]) log(line);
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

/** The sessions that people made for the product `id` and that its account no longer lists are deleted: somebody said to stop using one, or signed in on another runner. `asOf`: when the account was asked, in ms. */
export function dropForgottenSessions(sessions: SavedSessions | undefined, id: string, listed: OwnSessions, asOf: number, log: (line: string) => void): void {
  const n = sessions?.keepOwn(id, listed, asOf) ?? 0;
  if (n > 0) log(`Deleted ${String(n)} sign-in${n === 1 ? '' : 's'} that a person made and Hoʻike no longer uses.`);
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
    output.write(harmless(prompt));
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
