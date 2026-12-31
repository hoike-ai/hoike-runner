import { randomInt } from 'node:crypto';
import { dirname } from 'node:path';
import type { Making } from '../contract/job.js';
import type { TestAccounts } from '../contract/transport.js';
import { inContainer } from '../net/host-forwarder.js';
import { whyNotLasting } from './lasting.js';
import type { SavedSessions } from './saved-sessions.js';
import { changeSecretsFileSoon, checkFolder, readSecretsFile, type FileEntries, type LockTimes, type SecretsFile } from './secrets-file.js';
import { SecureStoreError, secureStoreFor, storeOf, type SecureStore } from './secure-store.js';
import { SecretsError, checkPrivateFile, entryOf, fromStore, isStored, nameOfEntry, pendingEntryOf, secretsFileOf, type FileEntry, type NamedSecret } from './store.js';

// The values of test accounts that journeys make on this runner. Nobody ever sees the password: it is made here, before anyone signs up, and typed by its name like any other.
//   1. Before the sign-up the address and the password are kept as pending, under the making's own id. That write is also the proof that they can be kept: when it can't be done, or
//      would not last, nobody signs up.
//   2. Every stage types the pending values. What the role signs in with now stays as it is, and is never typed in their place.
//   3. When the account has signed in, its values and the old ones change places, in one write of the file: the old ones wait where the new ones did.
//   4. Hoʻike hears which account is in use, and says which are made and which nobody wants (`settle`). Once the new one is made, the old values go. If it is unwanted, they come back.
// So at every moment the file holds what the role signs in with, and the values of any account that may exist. A crash, or an end that Hoʻike never hears, loses neither.

/** The account can't be made, or its values taken into use, because of this runner's store. The message is for a person, and holds no value. */
export class StoreRefused extends Error {
  constructor(message: string, cause?: unknown) { super(message, { cause }); this.name = 'StoreRefused'; }
}
/** This runner doesn't hold the values of the account that a later stage needs. */
export class ValuesMissing extends Error {
  constructor() { super('This runner doesn’t hold the sign-in of the account that was being made: it was made on another runner, or its values were deleted. Make the account again.'); this.name = 'ValuesMissing'; }
}

/** Which account: the making, and the product and environment its values are for. */
export interface AccountPlace { making: Pick<Making, 'id' | 'email' | 'password' | 'stage'>; product: string; environment: { id: string; name: string } }

export interface MadeAccounts {
  /** Before the sign-up: keeps the address and a new password as pending, or finds those a stage that was run before kept. Throws `StoreRefused`. */
  begin(account: AccountPlace): Promise<void>;
  /** Before a later stage: throws `ValuesMissing` when the account's values are not here. */
  find(account: AccountPlace): void;
  /** Once it signed in: its values are what the role signs in with, and the old ones are kept in their place. Again: nothing. Throws `StoreRefused`, and the values stay pending. */
  use(account: AccountPlace): Promise<void>;
  /** The accounts that roles sign in with now, of one product or of all. Undefined: the file can't be read. */
  inUse(product?: string): string[] | undefined;
  /**
   * Goes by what Hoʻike's record has: the values of an unwanted account are deleted, and what it took the place of comes back into use; what a made one took the place of is deleted.
   * `told`: the accounts Hoʻike was told are in use. One that has come into use since stays until the next time. Answers the names of the values that went, by why, of those that are in use
   * again, and of all whose value in use is another now.
   */
  settle(listed: TestAccounts, told: readonly string[]): Promise<Settled>;
}

export interface Settled { unwanted: string[]; replaced: string[]; back: string[]; changed: string[] }

const CLASSES = ['abcdefghijkmnopqrstuvwxyz', 'ABCDEFGHJKLMNPQRSTUVWXYZ', '23456789', '!@#$%*-_+?'] as const;
const PASSWORD_LENGTH = 24;

/** A password an app with any usual rule takes: 24 characters, some of every class, none that is easily read as another. */
export function makePassword(): string {
  const pick = (from: string): string => from[randomInt(from.length)]!;
  const chars = CLASSES.flatMap((c) => [pick(c), pick(c)]);
  while (chars.length < PASSWORD_LENGTH) chars.push(pick(CLASSES.join('')));
  for (let i = chars.length - 1; i > 0; i--) { const j = randomInt(i + 1); [chars[i], chars[j]] = [chars[j]!, chars[i]!]; }
  return chars.join('');
}

const NOBODY = 'Nobody signed up.';
const VOLUME = 'Give the runner a small volume that lasts, name a file in a folder on it with HOIKE_SECRETS_FILE, and let every replica that uses the same key share it';
const CANNOT_WRITE = new Set(['EROFS', 'EACCES', 'EPERM', 'EBUSY', 'ENOSPC', 'EDQUOT', 'ENOTDIR', 'ENOENT']);

/** What went wrong with the store, in words. */
function refusedBy(err: unknown, path: string): string {
  if (err instanceof SecretsError || err instanceof SecureStoreError) return err.message;
  const code = (err as NodeJS.ErrnoException | undefined)?.code;
  if (code !== undefined && CANNOT_WRITE.has(code)) return `This runner can’t write its secrets file ${path} (${code}). ${code === 'EROFS' || code === 'EBUSY' ? `${VOLUME}: a mounted secret, or a single mounted file, can’t be changed` : 'Make the file and its folder this user’s own'}.`;
  throw err;
}

export interface MadeAccountsDeps {
  env: NodeJS.ProcessEnv;
  /** Seams for tests. */
  platform?: NodeJS.Platform;
  mounts?: () => string | undefined;
  password?: () => string;
  times?: LockTimes;
}

/** An entry under another key: a secure store goes on keeping its value where it was put. */
const moved = (entry: FileEntry, from: string): FileEntry => (isStored(entry) ? { ...entry, at: entry.at ?? from } : entry);
const accountIn = (entry: FileEntry | undefined): string | undefined => (typeof entry === 'object' ? entry.account : undefined);

/**
 * The file as Hoʻike's record has it. For each name of an environment there is a row: what is in use, what that took the place of, and so on back. Whatever is unwanted falls out of it, and
 * everything behind an account that is made. `gone`: the entries that went, by the key they had. `changed`: the keys in use whose value is not in use any more; `back`: those that have an older one again.
 */
function settled(all: Readonly<FileEntries>, { listed, told }: { listed: ReadonlyMap<string, TestAccounts[number]>; told: ReadonlySet<string> }): { all: FileEntries; gone: Array<[string, FileEntry]>; changed: string[]; back: string[] } {
  const out: FileEntries = { ...all };
  const gone: Array<[string, FileEntry]> = [];
  const changed: string[] = [];
  const back: string[] = [];
  const unwanted = (id: string | undefined): boolean => id !== undefined && listed.get(id)?.unwanted === true;
  const made = (id: string | undefined): boolean => id !== undefined && listed.get(id)?.made === true;
  const seen = new Set<string>();
  for (const key of Object.keys(all)) {
    const { name, environment, pending } = nameOfEntry(key);
    if (environment === undefined || pending !== undefined) continue;
    const row: Array<[string, FileEntry]> = [];
    for (let at: string | undefined = key; at !== undefined && all[at] !== undefined && !seen.has(at);) {
      seen.add(at);
      row.push([at, all[at]!]);
      const its = accountIn(all[at]);
      at = its === undefined ? undefined : pendingEntryOf(name, environment, its);
    }
    const first = accountIn(row[0]![1]);
    // It came into use after Hoʻike was told, so what Hoʻike says of it isn't about that.
    if (first !== undefined && !told.has(first)) continue;
    const kept: typeof row = [];
    for (const r of row) {
      if (unwanted(accountIn(r[1])) || made(accountIn(kept.at(-1)?.[1]))) gone.push(r); else kept.push(r);
    }
    if (kept.length === row.length) continue;
    for (const [at] of row) delete out[at];
    let to = key;
    for (const [from, entry] of kept) {
      out[to] = to === from ? entry : moved(entry, from);
      const its = accountIn(entry);
      if (its !== undefined) to = pendingEntryOf(name, environment, its);
    }
    if (kept[0]?.[0] === key) continue;
    changed.push(key);
    if (kept.length > 0) back.push(key);
  }
  // Pending ones, and what waited behind an account whose place in use a person's own value has taken since.
  for (const [key, entry] of Object.entries(all)) {
    const { pending } = nameOfEntry(key);
    if (pending === undefined || seen.has(key)) continue;
    const its = accountIn(entry);
    if (its === pending ? !unwanted(its) : !(unwanted(its) || unwanted(pending) || made(pending))) continue;
    delete out[key];
    gone.push([key, entry]);
  }
  return { all: out, gone, changed, back };
}

export function madeAccountsOf({ env, platform, mounts, password = makePassword, times }: MadeAccountsDeps): MadeAccounts {
  const file = secretsFileOf(env);
  const namesOf = ({ making }: AccountPlace): [string, string] => [making.email.secret, making.password.secret];
  const pendingKey = (a: AccountPlace, name: string): string => pendingEntryOf(name, a.environment.id, a.making.id);
  /** The account's entry under `name`: pending, or in use already. */
  const its = (all: FileEntries, a: AccountPlace, name: string): { key: string; entry: Exclude<FileEntry, string> } | undefined => {
    for (const key of [pendingKey(a, name), entryOf(name, a.environment.id)]) {
      const entry = all[key];
      if (typeof entry === 'object' && entry.account === a.making.id) return { key, entry };
    }
    return undefined;
  };
  const valueOf = ({ key, entry }: { key: string; entry: Exclude<FileEntry, string> }): string => (isStored(entry) ? fromStore(key, entry, env) : entry).value;
  /** The copies a secure store has of values that nothing in the file refers to any more. One it can't delete stays there, unused. */
  const discard = (gone: ReadonlyArray<[string, FileEntry]>, left: FileEntries): void => {
    const used = new Set(Object.entries(left).flatMap(([key, e]) => (isStored(e) ? [`${e.store} ${e.at ?? key}`] : [])));
    for (const [key, e] of gone) if (isStored(e) && !used.has(`${e.store} ${e.at ?? key}`)) { try { storeOf(e.store, env)?.delete(e.at ?? key); } catch { /* unused */ } }
  };

  /** Where the values will be, once it is sure that a file there lasts and is this user's alone. */
  const lastingFile = (): SecretsFile => {
    if (file === undefined) throw new StoreRefused(`This runner has nowhere to keep a test account’s password: it has no home folder and no HOIKE_SECRETS_FILE. ${NOBODY}`);
    const why = whyNotLasting(file.path, { inContainer: inContainer(env), ...(mounts !== undefined ? { mounts } : {}) });
    if (why !== undefined) throw new StoreRefused(`This runner can’t keep a test account’s password: its secrets file is ${file.path}, and ${why}. ${VOLUME}. ${NOBODY}`);
    return file;
  };

  return {
    async begin(a) {
      const where = lastingFile();
      const [email, pass] = namesOf(a);
      try {
        if (!where.ownFolder) {
          checkFolder(dirname(where.path));
          try { checkPrivateFile(where.path); } catch (err) { if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err; }
        }
        const kept = readSecretsFile(where.path);
        const [had, hadPass] = [its(kept, a, email), its(kept, a, pass)];
        let secret: string | undefined;
        if (had !== undefined && hadPass !== undefined) {
          if (valueOf(had) !== a.making.email.address) throw new StoreRefused(`This runner keeps another address for this account than the one it was given. ${NOBODY} Make the account again.`);
          secret = valueOf(hadPass);
        }
        const values: Array<[string, string]> = [[email, a.making.email.address], [pass, secret ?? password()]];
        // The proof that the file can be written is to write it, also when the values are there: a store that was made read-only since must be known now, not after the sign-up.
        const put = (store: SecureStore | undefined): Promise<void> => {
          for (const [name, value] of values) store?.set(pendingKey(a, name), value);
          return changeSecretsFileSoon(where, (all) => {
            for (const [name, value] of values) {
              const now = its(all, a, name);
              if (now !== undefined) continue; // kept meanwhile, or in use already: someone may have signed up with it
              const kept: Omit<NamedSecret, 'value'> = { products: [a.product], account: a.making.id };
              all[pendingKey(a, name)] = store !== undefined ? { store: store.kind, ...kept } : { value, ...kept };
            }
          }, times);
        };
        if (secret === undefined) {
          const store = secureStoreFor(env, platform);
          try { await put(store); } catch (err) {
            // The store said no (locked, refused): the file, as on a computer with none.
            if (!(err instanceof SecureStoreError) || store === undefined) throw err;
            await put(undefined);
          }
        } else await proveWritable(where, times);
        const now = readSecretsFile(where.path);
        for (const [name, value] of values) {
          const it = its(now, a, name);
          if (it === undefined || valueOf(it) !== value) throw new StoreRefused(`This runner’s secrets file ${where.path} didn’t keep what was written to it. ${NOBODY}`);
        }
      } catch (err) {
        if (err instanceof StoreRefused) throw err;
        throw new StoreRefused(`${refusedBy(err, where.path)} ${NOBODY}`, err);
      }
    },

    find(a) {
      let all: FileEntries;
      try { all = file === undefined ? {} : readSecretsFile(file.path); } catch (err) { throw new StoreRefused(refusedBy(err, file!.path), err); }
      if (namesOf(a).some((n) => its(all, a, n) === undefined)) throw new ValuesMissing();
    },

    async use(a) {
      if (file === undefined) throw new ValuesMissing();
      try {
        await changeSecretsFileSoon(file, (all) => {
          for (const name of namesOf(a)) {
            const from = pendingKey(a, name);
            const to = entryOf(name, a.environment.id);
            const it = its(all, a, name);
            if (it === undefined) throw new ValuesMissing();
            if (it.key === to) continue;
            const was = all[to];
            // The sites a person confirmed were for the old values. These go only where Hoʻike accepts, which is where they were just shown to work.
            all[to] = moved(it.entry, from);
            if (was === undefined) delete all[from]; else all[from] = moved(was, to);
          }
        }, times);
      } catch (err) {
        if (err instanceof ValuesMissing) throw err;
        throw new StoreRefused(`The account signs in, but its values couldn’t be taken into use, so the role still signs in as before. ${refusedBy(err, file.path)} Then run the check again.`, err);
      }
    },

    inUse(product) {
      let all: FileEntries;
      try { all = file === undefined ? {} : readSecretsFile(file.path); } catch { return undefined; }
      return [...new Set(Object.entries(all).flatMap(([key, e]) => {
        const { environment, pending } = nameOfEntry(key);
        return typeof e === 'object' && e.account !== undefined && environment !== undefined && pending === undefined && (product === undefined || e.products?.includes(product) !== false) ? [e.account] : [];
      }))];
    },

    async settle(listed, told) {
      const nothing: Settled = { unwanted: [], replaced: [], back: [], changed: [] };
      if (file === undefined || !listed.some((a) => a.unwanted === true || a.made === true)) return nothing;
      const of = { listed: new Map(listed.map((a) => [a.id, a])), told: new Set(told) };
      // Asked every half minute, and nearly always for nothing: only a file that something changes in is locked.
      if (settled(readSecretsFile(file.path), of).gone.length === 0) return nothing;
      const { out, left } = await changeSecretsFileSoon(file, (all) => {
        const now = settled(all, of);
        for (const key of Object.keys(all)) if (!(key in now.all)) delete all[key];
        Object.assign(all, now.all);
        return { out: now, left: { ...now.all } };
      }, times);
      discard(out.gone, left);
      const names = (keys: readonly string[]): string[] => [...new Set(keys.map((k) => nameOfEntry(k).name))];
      const wanted = ([, e]: [string, FileEntry]): boolean => of.listed.get(accountIn(e) ?? '')?.unwanted !== true;
      return { unwanted: names(out.gone.filter((g) => !wanted(g)).map(([k]) => k)), replaced: names(out.gone.filter(wanted).map(([k]) => k)), back: names(out.back), changed: names(out.changed) };
    },
  };
}

/** Writes the file as it is: what can't be written now throws. */
async function proveWritable(where: SecretsFile, times: LockTimes | undefined): Promise<void> {
  await changeSecretsFileSoon(where, () => undefined, { ...times, rewrite: true });
}

/**
 * One ask of the account: Hoʻike is told which test accounts are in use here, and the values go by what it answers, with the saved sign-ins that were made with those that changed. What can't
 * be written now is tried again at the next ask.
 */
export async function settleAccounts(accounts: MadeAccounts, sessions: SavedSessions | undefined, listed: TestAccounts, told: readonly string[] | undefined, log: (line: string) => void): Promise<void> {
  if (told === undefined) return; // the file can't be read, so nothing in it is touched
  let out: Settled;
  try {
    out = await accounts.settle(listed, told);
  } catch (err) {
    log(`The values of a test account that is no longer wanted couldn’t be deleted yet. ${err instanceof SecretsError ? err.message : 'The secrets file could not be written.'}`);
    return;
  }
  if (out.changed.length > 0) sessions?.dropNaming(out.changed);
  if (out.unwanted.length > 0) log(`Deleted the values of a test account that is no longer wanted: ${out.unwanted.join(', ')}.`);
  if (out.replaced.length > 0) log(`Deleted the values that a new test account took the place of: ${out.replaced.join(', ')}.`);
  if (out.back.length > 0) log(`The values that it had taken the place of are in use again: ${out.back.join(', ')}.`);
}
