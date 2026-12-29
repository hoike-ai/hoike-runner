import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { dropRetiredSessions, runSecretsCommand, type SecretsCommandDeps } from './command.js';
import { savedSessionsIn, sessionsDirOf } from './saved-sessions.js';
import { keychainPassword, onPath, secureStoreFor } from './secure-store.js';
import { saysYes } from './test-kit.js';
import { loadSecrets } from './store.js';

// PW1: `hoike-runner secrets set` keeps a value in the computer's own secure store where there is one, and the secrets file says only where. On macOS that is the Keychain, through
// `security`. These tests put a fake `security` first and alone on PATH: no test writes to the real Keychain. The fake keeps its items in a scratch folder and records every
// command line it was given, so a test can show that a value never sits on one.

// Made up at run time, so no value is written in this file.
const VALUE = `pw1-${randomBytes(9).toString('base64url')}`;
const ACCENTED = `pässwörd-${randomBytes(6).toString('hex')}`;

const dirs: string[] = [];
const scratch = (): string => { const d = mkdtempSync(join(tmpdir(), 'hoike-keychain-')); dirs.push(d); return d; };
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

/** A fake `security`: add-generic-password (through -i, on standard input), find-generic-password -g, delete-generic-password. FAKE_KEYCHAIN_REFUSE makes it refuse to add. */
function fakeSecurity(): { bin: string; store: string; calls: () => string[][]; items: () => Record<string, string> } {
  const bin = scratch();
  const store = scratch();
  const script = `#!${process.execPath}
const fs = require('fs'); const path = require('path');
const dir = process.env.FAKE_KEYCHAIN_DIR; const file = path.join(dir, 'items.json');
const items = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {};
const save = () => fs.writeFileSync(file, JSON.stringify(items));
fs.appendFileSync(path.join(dir, 'calls.log'), JSON.stringify(process.argv.slice(2)) + '\\n');
const opt = (a, f) => { const i = a.indexOf(f); return i < 0 ? undefined : a[i + 1]; };
function cmd(a) {
  const key = opt(a, '-s') + '/' + opt(a, '-a');
  if (a[0] === 'add-generic-password') {
    if (process.env.FAKE_KEYCHAIN_REFUSE) { process.stderr.write('refused\\n'); return 1; }
    if (items[key] !== undefined && !a.includes('-U')) return 45;
    items[key] = Buffer.from(opt(a, '-X'), 'hex').toString('hex'); save(); return 0;
  }
  if (a[0] === 'find-generic-password') {
    if (items[key] === undefined) { process.stderr.write('security: SecKeychainSearchCopyNext: The specified item could not be found in the keychain.\\n'); return 44; }
    const bytes = Buffer.from(items[key], 'hex');
    process.stdout.write('keychain: "/Users/x/Library/Keychains/login.keychain-db"\\nclass: "genp"\\n');
    const printable = [...bytes].every((b) => b >= 0x20 && b < 0x7f);
    if (a.includes('-g')) process.stderr.write(printable ? 'password: "' + bytes.toString() + '"\\n' : 'password: 0x' + bytes.toString('hex').toUpperCase() + '  "' + bytes.toString('latin1') + '"\\n');
    return 0;
  }
  if (a[0] === 'delete-generic-password') { if (items[key] === undefined) return 44; delete items[key]; save(); return 0; }
  return 2;
}
const args = process.argv.slice(2);
if (args[0] === '-i') {
  const lines = fs.readFileSync(0, 'utf8').split('\\n').filter(Boolean);
  for (const l of lines) cmd(l.trim().split(/\\s+/));
  process.exit(0); // as the real one: -i answers 0 whatever its commands did
}
process.exit(cmd(args));
`;
  writeFileSync(join(bin, 'security'), script);
  chmodSync(join(bin, 'security'), 0o755);
  return {
    bin, store,
    calls: () => (existsSync(join(store, 'calls.log')) ? readFileSync(join(store, 'calls.log'), 'utf8').trim().split('\n').map((l) => JSON.parse(l) as string[]) : []),
    items: () => (existsSync(join(store, 'items.json')) ? JSON.parse(readFileSync(join(store, 'items.json'), 'utf8')) as Record<string, string> : {}),
  };
}

function deps(env: NodeJS.ProcessEnv, answers: string[] = [VALUE, VALUE]) {
  const said: string[] = [];
  const queue = [...answers];
  const d: SecretsCommandDeps = { env, say: (l) => { said.push(l); }, interactive: true, ask: async () => queue.shift(), confirm: saysYes(), platform: 'darwin' };
  return { d, out: () => said.join('\n') };
}

function setup(extra: NodeJS.ProcessEnv = {}) {
  const fake = fakeSecurity();
  const home = scratch();
  const env: NodeJS.ProcessEnv = { HOME: home, PATH: fake.bin, FAKE_KEYCHAIN_DIR: fake.store, ...extra };
  return { fake, home, env, file: join(home, '.config', 'hoike-runner', 'secrets.json') };
}

describe('secrets in the macOS Keychain (PW1)', () => {
  it('set keeps the value in the Keychain, never on a command line; the file says only where; the runner reads it back', async () => {
    const { fake, env, file } = setup();
    const { d, out } = deps(env);
    expect(await runSecretsCommand(['set', 'owner_password'], d)).toBe(0);
    expect(fake.items()).toEqual({ 'hoike-runner/owner_password': Buffer.from(VALUE).toString('hex') });
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ owner_password: { store: 'keychain', origins: ['https://books.test'] } });
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(readFileSync(file, 'utf8')).not.toContain(VALUE);
    for (const argv of fake.calls()) expect(argv.join(' ')).not.toContain(VALUE);
    expect(fake.calls().some((a) => a[0] === '-i')).toBe(true); // the value went in on standard input
    expect(out()).not.toContain(VALUE);
    expect(out()).toMatch(/^Saved owner_password in the macOS Keychain \(its sites in .*secrets\.json\)\./m);
    expect(loadSecrets(env).get('owner_password')?.value).toBe(VALUE);
  });

  it('keeps a value with letters outside ASCII exactly', async () => {
    const { env } = setup();
    expect(await runSecretsCommand(['set', 'admin_password'], deps(env, [ACCENTED, ACCENTED]).d)).toBe(0);
    expect(loadSecrets(env).get('admin_password')?.value).toBe(ACCENTED);
  });

  it('values already in the file keep working beside it; setting one again moves it into the Keychain and out of the file, with the sites just confirmed and no others; confirm keeps it there', async () => {
    const { fake, env, file } = setup();
    const { ownFolder, writePrivateFile } = await import('../setup/files.js');
    ownFolder(join(file, '..'));
    writePrivateFile(file, JSON.stringify({ owner_email: 'owner@books.test', owner_password: { value: 'an-old-value-1', sites: ['https://login.books-idp.test'] } }));
    expect(loadSecrets(env).get('owner_password')?.value).toBe('an-old-value-1');
    expect(await runSecretsCommand(['set', 'owner_password'], deps(env).d)).toBe(0);
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ owner_email: 'owner@books.test', owner_password: { store: 'keychain', origins: ['https://books.test'] } });
    const added = ['https://sso.books.test', ''];
    expect(await runSecretsCommand(['confirm', 'owner_password'], { ...deps(env).d, confirm: async (p) => (p.endsWith('[y/N] ') ? 'y' : p.startsWith('Your app') ? 'https://books.test' : added.shift()) })).toBe(0);
    expect(JSON.parse(readFileSync(file, 'utf8')).owner_password).toEqual({ store: 'keychain', origins: ['https://books.test', 'https://sso.books.test'] });
    const store = loadSecrets(env);
    expect(store.get('owner_email')?.value).toBe('owner@books.test');
    expect(store.get('owner_password')).toEqual({ value: VALUE, origins: ['https://books.test', 'https://sso.books.test'] });
    expect(Object.keys(fake.items())).toEqual(['hoike-runner/owner_password']);
  });

  it('list says which one holds each name', async () => {
    const { env } = setup();
    await runSecretsCommand(['set', 'owner_password'], deps(env).d);
    await runSecretsCommand(['set', 'owner_email'], deps({ ...env, HOIKE_SECRETS_STORE: 'file' }, ['owner@books.test', 'owner@books.test']).d);
    const l = deps({ ...env, HOIKE_SECRET_API_TOKEN: 'an-env-token' });
    expect(await runSecretsCommand(['list'], l.d)).toBe(0);
    expect(l.out()).toMatchInlineSnapshot(`
      "api_token       (environment)  nowhere yet: no site was confirmed for it
      owner_email     (file)         only on https://books.test
      owner_password  (Keychain)     only on https://books.test"
    `);
  });

  it('unset deletes it from the Keychain and the file, and the sessions that used it', async () => {
    const { fake, env, file } = setup();
    await runSecretsCommand(['set', 'owner_password'], deps(env).d);
    const sessions = savedSessionsIn(sessionsDirOf(env)!);
    sessions.write({ product: 'books', role: 'owner', site: 'https://books.test' }, { recipe: 'r', names: ['owner_email', 'owner_password'] }, { cookies: [{ name: 'sid', value: 'abc12345', domain: 'books.test' }], origins: [] });
    sessions.write({ product: 'books', role: 'admin', site: 'https://books.test' }, { recipe: 'r', names: ['admin_password'] }, { cookies: [{ name: 'sid', value: 'def67890', domain: 'books.test' }], origins: [] });
    const u = deps(env);
    expect(await runSecretsCommand(['unset', 'owner_password'], u.d)).toBe(0);
    expect(u.out()).toBe('Deleted owner_password from the macOS Keychain and 1 saved sign-in that used it. A running runner picks this up by itself.');
    expect(fake.items()).toEqual({});
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({});
    expect(sessions.read({ product: 'books', role: 'owner', site: 'https://books.test' }, 'r', ['https://books.test'])).toBeUndefined();
    expect(sessions.read({ product: 'books', role: 'admin', site: 'https://books.test' }, 'r', ['https://books.test'])).toBeDefined();
  });

  it('a Keychain that refuses: the file, and the person is told', async () => {
    const { env, file } = setup({ FAKE_KEYCHAIN_REFUSE: '1' });
    const { d, out } = deps(env);
    expect(await runSecretsCommand(['set', 'owner_password'], d)).toBe(0);
    expect(out()).toMatch(/^the macOS Keychain could not keep owner_password\.\nSaved owner_password in .*secrets\.json\./m);
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ owner_password: { value: VALUE, origins: ['https://books.test'] } });
    expect(statSync(file).mode & 0o777).toBe(0o600);
  });

  it('a value gone from the Keychain: the runner says so by name, and quotes nothing', async () => {
    const { fake, env } = setup();
    await runSecretsCommand(['set', 'owner_password'], deps(env).d);
    rmSync(join(fake.store, 'items.json'));
    expect(() => loadSecrets(env)).toThrow('The secret owner_password is not in the macOS Keychain any more. Set it again: hoike-runner secrets set owner_password');
  });
});

describe('the file is the fallback (PW1)', () => {
  it('with no `security` on PATH, with HOIKE_SECRETS_FILE, or with HOIKE_SECRETS_STORE=file, set writes the file at mode 600', async () => {
    const fake = fakeSecurity();
    const noStore = { HOME: scratch(), PATH: scratch() };
    const named = join(scratch(), 'mine.json');
    for (const env of <Array<Record<string, string>>>[noStore, { HOME: scratch(), PATH: fake.bin, FAKE_KEYCHAIN_DIR: fake.store, HOIKE_SECRETS_FILE: named }, { HOME: scratch(), PATH: fake.bin, FAKE_KEYCHAIN_DIR: fake.store, HOIKE_SECRETS_STORE: 'file' }]) {
      const { d, out } = deps(env);
      expect(await runSecretsCommand(['set', 'owner_password'], d)).toBe(0);
      const file = env['HOIKE_SECRETS_FILE'] ?? join(env['HOME']!, '.config', 'hoike-runner', 'secrets.json');
      expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ owner_password: { value: VALUE, origins: ['https://books.test'] } });
      expect(statSync(file).mode & 0o777).toBe(0o600);
      expect(out()).not.toContain(VALUE);
      expect(loadSecrets(env).get('owner_password')?.value).toBe(VALUE);
    }
    expect(fake.items()).toEqual({});
  });

  it('never reaches the system’s own `security`: with no PATH there is no store at all', () => {
    expect(onPath('security', {})).toBeUndefined();
    expect(secureStoreFor({ HOME: '/nowhere' }, 'darwin')).toBeUndefined();
    expect(secureStoreFor({ PATH: '' }, 'darwin')).toBeUndefined();
  });
});

describe('clear-sessions', () => {
  it('deletes every saved sign-in', async () => {
    const env = { HOME: scratch() };
    const sessions = savedSessionsIn(sessionsDirOf(env)!);
    for (const role of ['owner', 'admin']) sessions.write({ product: 'books', role, site: 'https://books.test' }, { recipe: 'r', names: [`${role}_password`] }, { cookies: [{ name: 'sid', value: `v-${role}-1`, domain: 'books.test' }], origins: [] });
    const c = deps(env);
    expect(await runSecretsCommand(['clear-sessions'], c.d)).toBe(0);
    expect(c.out()).toBe('Deleted 2 saved sign-ins. Each role signs in again on its next job.');
    expect(sessions.clear()).toBe(0);
  });
});

describe('when a saved sign-in is deleted (PW1)', () => {
  const key = (role: string) => ({ product: 'books', role, site: 'https://books.test' });
  const fill = (env: NodeJS.ProcessEnv) => {
    const sessions = savedSessionsIn(sessionsDirOf(env)!);
    for (const role of ['owner', 'admin', 'editor']) sessions.write(key(role), { recipe: 'r', names: [`${role}_password`] }, { cookies: [{ name: 'sid', value: `v-${role}-1`, domain: 'books.test' }], origins: [] });
    const has = (role: string): boolean => sessions.read(key(role), 'r', ['https://books.test']) !== undefined;
    return { sessions, has };
  };

  it('a secret set again: the sessions signed in with the old value go', async () => {
    const env = { HOME: scratch() };
    const { has } = fill(env);
    expect(await runSecretsCommand(['set', 'owner_password'], deps(env).d)).toBe(0);
    expect([has('owner'), has('admin'), has('editor')]).toEqual([false, true, true]);
  });

  it('a role Hoʻike no longer lists (retired): its session goes; when Hoʻike can’t answer, nothing goes', () => {
    const env = { HOME: scratch() };
    const { sessions, has } = fill(env);
    const said: string[] = [];
    const books = { id: 'books', key: 'books' };
    dropRetiredSessions(sessions, books, undefined, (l) => said.push(l));
    expect([has('owner'), has('admin'), has('editor')]).toEqual([true, true, true]);
    dropRetiredSessions(sessions, books, [{ product: 'books', role: 'owner', roleName: 'Owner', names: ['owner_password'], addresses: [], sites: [] }, { product: 'books', role: 'admin', roleName: 'Admin', names: ['admin_password'], addresses: [], sites: [] }], (l) => said.push(l));
    expect([has('owner'), has('admin'), has('editor')]).toEqual([true, true, false]);
    expect(said).toEqual(['Deleted 1 saved sign-in of roles that no longer sign in here.']);
  });

  it('one product’s start keeps every other product’s sessions: it drops only its own retired roles', () => {
    const env = { HOME: scratch() };
    const sessions = savedSessionsIn(sessionsDirOf(env)!);
    const state = { cookies: [{ name: 'sid', value: 'v', domain: 'books.test' }], origins: [] };
    // Product A (id prd_a, key shop) and product B (id prd_b, key blog), each with an owner signed in.
    const a = { product: 'prd_a', role: 'owner', site: 'https://books.test' };
    const b = { product: 'prd_b', role: 'owner', site: 'https://books.test' };
    const bEditor = { product: 'prd_b', role: 'editor', site: 'https://books.test' };
    sessions.write(a, { recipe: 'r', names: ['a_password'] }, state);
    sessions.write(b, { recipe: 'r', names: ['b_password'] }, state);
    sessions.write(bEditor, { recipe: 'r', names: ['b_password'] }, state);
    const said: string[] = [];
    // A's Hoʻike lists A's owner only, and says nothing of B's roles.
    dropRetiredSessions(sessions, { id: 'prd_a', key: 'shop' }, [{ product: 'shop', role: 'owner', roleName: 'Owner', names: ['a_password'], addresses: [], sites: [] }], (l) => said.push(l));
    expect(sessions.read(a, 'r', ['https://books.test'])).toBeDefined();
    expect(sessions.read(b, 'r', ['https://books.test'])).toBeDefined();
    expect(sessions.read(bEditor, 'r', ['https://books.test'])).toBeDefined();
    expect(said).toEqual([]);
    // B's Hoʻike lists B's owner only: B's editor goes, and nothing of A's.
    dropRetiredSessions(sessions, { id: 'prd_b', key: 'blog' }, [{ product: 'blog', role: 'owner', roleName: 'Owner', names: ['b_password'], addresses: [], sites: [] }, { product: 'shop', role: 'editor', roleName: 'Editor', names: [], addresses: [], sites: [] }], (l) => said.push(l));
    expect(sessions.read(bEditor, 'r', ['https://books.test'])).toBeUndefined();
    expect(sessions.read(b, 'r', ['https://books.test'])).toBeDefined();
    expect(sessions.read(a, 'r', ['https://books.test'])).toBeDefined();
    // Without the product's id (a record from before it was kept), nothing is dropped.
    dropRetiredSessions(sessions, undefined, [], (l) => said.push(l));
    expect(sessions.read(a, 'r', ['https://books.test'])).toBeDefined();
  });
});

describe('reading what `security find-generic-password -g` says', () => {
  it('takes the quoted text, or the exact bytes when it gives hex', () => {
    expect(keychainPassword('password: "a "quoted" one"\n')).toBe('a "quoted" one');
    expect(keychainPassword(`password: 0x${Buffer.from('pässwörd').toString('hex').toUpperCase()}  "p\\303\\244ssw\\303\\266rd"\n`)).toBe('pässwörd');
    expect(keychainPassword('nothing here\n')).toBeUndefined();
  });
});
