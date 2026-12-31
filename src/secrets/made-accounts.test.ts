import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { StoreRefused, ValuesMissing, madeAccountsOf, makePassword, settleAccounts, type AccountPlace } from './made-accounts.js';
import { savedSessionsIn } from './saved-sessions.js';
import { loadSecrets, secretsAt } from './store.js';

// The values of a test account from before its sign-up until it is deleted, on a real file. A crash is a runner that is never asked again: a new one over the same file goes on.

const SITE = 'https://books.test';
let dir: string;
let file: string;
let env: NodeJS.ProcessEnv;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'hoike-made-')); file = join(dir, 'secrets.json'); env = { HOME: dir, HOIKE_SECRETS_FILE: file }; });
afterEach(() => { chmodSync(dir, 0o700); rmSync(dir, { recursive: true, force: true }); });

const place = (id = 'acc_1', address = `${id}@inbox.test`): AccountPlace => ({
  making: { id, stage: 'sign_up', email: { secret: 'admin_email', address }, password: { secret: 'admin_password' } }, product: 'books', environment: { id: 'env_1', name: 'Staging' },
});
const runner = (over: Partial<Parameters<typeof madeAccountsOf>[0]> = {}) => madeAccountsOf({ env, ...over });
const accepted = { sites: [SITE], production: ['https://www.books.test'] };
/** What a job gets: one of the making `id`, or any other. */
const values = (id?: string, product = 'books', environment = 'env_1'): Array<string | undefined> => {
  const s = secretsAt(loadSecrets(env), { product, environment, accepted, ...(id !== undefined ? { making: { id, names: ['admin_email', 'admin_password'] } } : {}) });
  return ['admin_email', 'admin_password'].map((n) => s.get(n)?.value);
};
/** One ask of the account, as the runner does it: what is in use is told, and the values go by the answer. */
const hears = async (listed: Array<{ id: string; made?: true; unwanted?: true }>, r = runner(), sessions?: ReturnType<typeof savedSessionsIn>): Promise<string[]> => {
  const said: string[] = [];
  await settleAccounts(r, sessions, listed.map((a) => ({ ...a, role: 'admin', environment: 'env_1' })), r.inUse(), (l) => said.push(l));
  return said;
};
const OLD = ['old@books.test', 'old password'];
/** One was confirmed for a Production address too, where a made account's values never go. */
const withOld = (): void => writeFileSync(file, JSON.stringify({ 'admin_email@env_1': { value: OLD[0], origins: [SITE] }, 'admin_password@env_1': { value: OLD[1], origins: [SITE, 'https://www.books.test'] }, admin_password: 'for every other place' }), { mode: 0o600 });

describe('the password', () => {
  it('has 24 characters, some of every class, and is never the same', () => {
    const made = Array.from({ length: 200 }, makePassword);
    for (const p of made) { expect(p).toHaveLength(24); for (const c of [/[a-z]/, /[A-Z]/, /\d/, /[^A-Za-z0-9]/]) expect(p).toMatch(c); }
    expect(new Set(made).size).toBe(200);
  });
});

describe('making an account', () => {
  it('its values wait beside the role’s own, and take their place only at the end', async () => {
    withOld();
    await runner().begin(place());
    const [email, password] = values('acc_1');
    expect(email).toBe('acc_1@inbox.test');
    expect(password).toHaveLength(24);
    expect(values()).toEqual(OLD); // every other job goes on as before
    await runner().use(place());
    expect(values()).toEqual([email, password]);
    expect(values('acc_1')).toEqual([email, password]);
    expect(secretsAt(loadSecrets(env), { product: 'books', environment: 'env_1', accepted }).get('admin_password')?.origins).toEqual([SITE]);
    // The old ones stay, and are used by nothing, until Hoʻike says that the new account is made.
    expect(readFileSync(file, 'utf8')).toContain('old password');
    expect(await hears([{ id: 'acc_1' }])).toEqual([]);
    expect(readFileSync(file, 'utf8')).toContain('old password');
    expect(await hears([{ id: 'acc_1', made: true }])).toEqual(['Deleted the values that a new test account took the place of: admin_email, admin_password.']);
    expect(readFileSync(file, 'utf8')).not.toContain('old password');
    expect(values()).toEqual([email, password]);
    expect(readFileSync(file, 'utf8')).toContain('for every other place');
    expect(values(undefined, 'another')).toEqual([undefined, 'for every other place']); // another product's jobs, and another environment's
    expect(values(undefined, 'books', 'env_2')).toEqual([undefined, 'for every other place']);
  });

  it('a crash after any stage loses neither the old values nor the new ones', async () => {
    withOld();
    await runner().begin(place());
    const made = values('acc_1');
    await runner().begin(place()); // the sign-up again
    expect([values('acc_1'), values()]).toEqual([made, OLD]);
    runner().find(place()); // the role, or the check, again
    await runner().use(place());
    await runner().use(place()); // the answer was lost: the check again
    runner().find(place());
    expect([values('acc_1'), values()]).toEqual([made, made]);
  });

  it('a crash between a write and its move leaves the old file whole, and the next one goes on', async () => {
    withOld();
    await runner().begin(place());
    const made = values('acc_1');
    writeFileSync(`${file}.lock`, 'a crashed writer');
    writeFileSync(join(dir, '.secrets.json.half'), '{"admin_email@env_1": {"val');
    expect([values('acc_1'), values()]).toEqual([made, OLD]);
    await runner({ times: { leftOverMs: 100 } }).use(place());
    expect(values()).toEqual(made);
  });

  it('a new making never gets the role’s old values in place of its own', async () => {
    withOld();
    expect(values('acc_9')).toEqual([undefined, undefined]);
    expect(() => runner().find(place('acc_9'))).toThrow(ValuesMissing);
    await expect(runner().use(place('acc_9'))).rejects.toThrow(ValuesMissing);
    expect(values()).toEqual(OLD);
  });

  it('keeps the address it has: another one for the same account is refused', async () => {
    await runner().begin(place());
    await expect(runner().begin(place('acc_1', 'other@inbox.test'))).rejects.toThrow(/another address.*Nobody signed up/);
  });

  it('replicas over one file make accounts at the same time, and each keeps its own', async () => {
    const ids = Array.from({ length: 6 }, (_, i) => `acc_${String(i)}`);
    await Promise.all(ids.map((id) => runner().begin(place(id))));
    const made = ids.map((id) => values(id));
    expect(made.map(([e]) => e)).toEqual(ids.map((id) => `${id}@inbox.test`));
    expect(new Set(made.map(([, p]) => p)).size).toBe(6);
  });
});

describe('a store that can’t keep them refuses before anyone signs up', () => {
  const refusal = async (r = runner()): Promise<string> => {
    const err = await r.begin(place()).then(() => undefined, (e: unknown) => e);
    expect(err).toBeInstanceOf(StoreRefused);
    expect((err as Error).message).toMatch(/Nobody signed up\.$/);
    return (err as Error).message;
  };

  it.skipIf(process.getuid?.() === 0)('one that can’t be written, also when it could before', async () => {
    chmodSync(dir, 0o500);
    expect(await refusal()).toMatch(/can’t write its secrets file.*EACCES/);
    chmodSync(dir, 0o700);
    await runner().begin(place());
    chmodSync(dir, 0o500);
    expect(await refusal()).toMatch(/can’t write its secrets file/);
  });

  it('one that goes with its container, and none at all', async () => {
    env['HOIKE_IN_CONTAINER'] = '1';
    expect(await refusal(runner({ mounts: () => '600 500 0:300 / / rw - overlay overlay rw' }))).toMatch(/go with the container.*volume that lasts.*every replica/);
    expect(existsSync(file)).toBe(false);
    expect(await refusal(madeAccountsOf({ env: {} }))).toMatch(/nowhere to keep/);
  });

  it('one that others can read or change', async () => {
    writeFileSync(file, '{}', { mode: 0o644 });
    chmodSync(file, 0o644);
    expect(await refusal()).toMatch(/other users/);
    rmSync(file);
    chmodSync(dir, 0o777);
    expect(await refusal()).toMatch(/can be changed by other users/);
  });
});

describe('in the computer’s own secure store', () => {
  /** A `security` that keeps its items in a folder, alone on PATH: the real Keychain is never asked. */
  const keychain = (): { items: () => string[] } => {
    const bin = join(dir, 'bin');
    const kept = join(dir, 'kept');
    mkdirSync(bin); mkdirSync(kept);
    writeFileSync(join(bin, 'security'), `#!${process.execPath}
const fs=require('fs'),path=require('path');
const opt=(a,f)=>{const i=a.indexOf(f);return i<0?undefined:a[i+1]};
const cmd=(a)=>{const f=path.join(${JSON.stringify(kept)},encodeURIComponent(opt(a,'-a')||''));
 if(a[0]==='add-generic-password'){fs.writeFileSync(f,Buffer.from(opt(a,'-X'),'hex'));return 0}
 if(!fs.existsSync(f)){process.stderr.write('security: SecKeychainSearchCopyNext: The specified item could not be found in the keychain.\\n');return 44}
 if(a[0]==='delete-generic-password'){fs.rmSync(f);return 0}
 process.stderr.write('password: "'+fs.readFileSync(f,'utf8')+'"\\n');return 0};
const args=process.argv.slice(2);
if(args[0]==='-i'){for(const l of fs.readFileSync(0,'utf8').split('\\n').filter(Boolean))cmd(l.trim().split(/\\s+/).map((w)=>w.replace(/^["']|["']$/g,'')));process.exit(0)}
process.exit(cmd(args));
`, { mode: 0o755 });
    env = { HOME: dir, PATH: bin };
    return { items: () => readdirSync(kept).map(decodeURIComponent).sort() };
  };

  it('the values stay where they were put when they are taken into use, the file has none, and an unwanted account leaves nothing', async () => {
    const { items } = keychain();
    const r = (): ReturnType<typeof runner> => runner({ platform: 'darwin' });
    await r().begin(place('acc_1'));
    const first = values('acc_1');
    await r().use(place('acc_1'));
    expect(values()).toEqual(first);
    await r().begin(place('acc_2'));
    const second = values('acc_2');
    expect(items()).toHaveLength(4);
    await r().use(place('acc_2'));
    expect(values()).toEqual(second);
    expect(items()).toHaveLength(4); // the first one's are kept until the second is confirmed
    await hears([{ id: 'acc_1', unwanted: true }, { id: 'acc_2', made: true }], r());
    expect(items()).toHaveLength(2);
    expect(values()).toEqual(second);
    const text = readFileSync(join(dir, '.config', 'hoike-runner', 'secrets.json'), 'utf8');
    for (const v of [...first, ...second]) expect(text).not.toContain(v);
    await hears([{ id: 'acc_2', unwanted: true }], r());
    expect(items()).toEqual([]);
  });
});

describe('Hoʻike and the runner never disagree on who signs in', () => {
  const made = async (id: string): Promise<Array<string | undefined>> => { await runner().begin(place(id)); await runner().use(place(id)); return values(); };

  it('a new account in use that turns out to be unwanted gives the old one its place back, a person’s values and an account’s alike', async () => {
    withOld();
    await made('acc_1');
    expect(runner().inUse()).toEqual(['acc_1']);
    expect([runner().inUse('books'), runner().inUse('another')]).toEqual([['acc_1'], []]);
    expect(await hears([{ id: 'acc_1', unwanted: true }])).toEqual(['Deleted the values of a test account that is no longer wanted: admin_email, admin_password.', 'The values that it had taken the place of are in use again: admin_email, admin_password.']);
    expect(values()).toEqual(OLD);
    expect(runner().inUse()).toEqual([]);

    const first = await made('acc_2');
    await hears([{ id: 'acc_2', made: true }]);
    await made('acc_3');
    await hears([{ id: 'acc_2', made: true }, { id: 'acc_3', unwanted: true }]);
    expect([values(), runner().inUse()]).toEqual([first, ['acc_2']]);
  });

  it('two in a row that Hoʻike never heard the end of: one that is unwanted falls out, and what it took the place of stays behind the other', async () => {
    withOld();
    await made('acc_1');
    const second = await made('acc_2');
    await hears([{ id: 'acc_1', unwanted: true }, { id: 'acc_2' }]);
    expect(values()).toEqual(second);
    await hears([{ id: 'acc_1', unwanted: true }, { id: 'acc_2', unwanted: true }]);
    expect(values()).toEqual(OLD);
  });

  it('an account that came into use after Hoʻike was told stays until the next ask', async () => {
    await made('acc_1');
    await settleAccounts(runner(), undefined, [{ id: 'acc_1', role: 'admin', environment: 'env_1', unwanted: true }], [], () => undefined);
    expect(values()[0]).toBe('acc_1@inbox.test');
  });

  it('values that a person set since are nobody’s to take back, and what waited behind the account goes', async () => {
    withOld();
    await made('acc_1');
    const all = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
    for (const n of ['admin_email@env_1', 'admin_password@env_1']) all[n] = { value: 'set by a person' };
    writeFileSync(file, JSON.stringify(all), { mode: 0o600 });
    await hears([{ id: 'acc_1', unwanted: true }]);
    expect(values()).toEqual(['set by a person', 'set by a person']);
    expect(readFileSync(file, 'utf8')).not.toContain('old password');
  });
});

describe('accounts that are no longer wanted', () => {
  it('lose their values, pending or in use, and the sign-ins saved with them; a listed or an unlisted one keeps its own', async () => {
    for (const id of ['acc_used', 'acc_pending', 'acc_kept', 'acc_unlisted']) await runner().begin(place(id));
    await runner().use(place('acc_used'));
    const sessions = savedSessionsIn(join(dir, 'sessions'));
    const at = (role: string) => ({ product: 'books', role, site: SITE });
    const state = { cookies: [{ name: 'sid', value: 'v', domain: 'books.test' }], origins: [] };
    sessions.write(at('admin'), { recipe: 'r', names: ['admin_email', 'admin_password'] }, state);
    sessions.write(at('reader'), { recipe: 'r', names: ['reader_password'] }, state);
    const listed = [{ id: 'acc_used', unwanted: true as const }, { id: 'acc_pending', unwanted: true as const }, { id: 'acc_kept' }];
    const secret = values('acc_used')[1]!;
    const said = await hears(listed, runner(), sessions);
    expect(values()).toEqual([undefined, undefined]);
    expect(values('acc_pending')).toEqual([undefined, undefined]);
    expect([values('acc_kept')[0], values('acc_unlisted')[0]]).toEqual(['acc_kept@inbox.test', 'acc_unlisted@inbox.test']);
    expect([sessions.has(at('admin')), sessions.has(at('reader'))]).toEqual([false, true]);
    expect(said).toEqual(['Deleted the values of a test account that is no longer wanted: admin_email, admin_password.']);
    expect(readFileSync(file, 'utf8')).not.toContain(secret);
    expect(await hears(listed, runner(), sessions)).toEqual([]); // asked every half minute
  });

  it.skipIf(process.getuid?.() === 0)('one whose values can’t be deleted now is said, and tried again', async () => {
    await runner().begin(place());
    const listed = [{ id: 'acc_1', unwanted: true as const }];
    chmodSync(dir, 0o500);
    expect((await hears(listed))[0]).toMatch(/couldn’t be deleted yet/);
    chmodSync(dir, 0o700);
    await hears(listed);
    expect(values('acc_1')).toEqual([undefined, undefined]);
  });
});
