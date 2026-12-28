import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadSecrets } from './store.js';
import { missingSecrets, runSecretsCommand, secretsFileOf, setSecret, type SecretsCommandDeps } from './command.js';

// `hoike-runner secrets set <name>` and `secrets list`. A value is typed at a prompt that does not echo, kept in a file only its owner can read, written whole and then moved into
// place, and never said: not in what the command prints, not in an error, not in a list.

const VALUE = 'correct-horse/9 &c';
const dirs: string[] = [];
const scratch = (): string => { const d = mkdtempSync(join(tmpdir(), 'hoike-secrets-')); dirs.push(d); return d; };
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

function deps(over: Partial<SecretsCommandDeps> & { answers?: Array<string | undefined> } = {}) {
  const home = over.env?.['HOME'] ?? scratch();
  const said: string[] = [];
  const asked: string[] = [];
  const answers = [...(over.answers ?? [VALUE, VALUE])];
  const d: SecretsCommandDeps = {
    env: { HOME: home }, say: (l) => { said.push(l); }, interactive: true,
    ask: async (prompt) => { asked.push(prompt); return answers.shift(); },
    confirm: async () => 'y',
    ...over,
  };
  return { d, said, asked, home, out: () => said.join('\n') };
}

describe('secrets set', () => {
  it('asks twice without echo, writes the value to a file of mode 600 in a folder of mode 700, and never says it', async () => {
    const { d, out, asked, home } = deps();
    expect(await runSecretsCommand(['set', 'owner_password'], d)).toBe(0);
    const file = join(home, '.config', 'hoike-runner', 'secrets.json');
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(statSync(join(file, '..')).mode & 0o777).toBe(0o700);
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ owner_password: VALUE });
    expect(asked).toEqual(['Value for owner_password (not shown): ', 'Type it again: ']);
    expect(out()).not.toContain(VALUE);
    expect(out().replaceAll(home, '~')).toMatchInlineSnapshot(`
      "Saved owner_password in ~/.config/hoike-runner/secrets.json. A running runner picks this up by itself.
      No --site was given, so owner_password will only be typed on your app’s own address. If your sign-in page is on another site, add it:
        hoike-runner secrets set owner_password --site https://login.example.com"
    `);
    // The runner reads what it wrote, with no variable set.
    expect(loadSecrets({ HOME: home }).get('owner_password')?.value).toBe(VALUE);
  });

  it('writes a new file whole and moves it into place: nothing else is left in the folder, and a value it replaces keeps its sites', async () => {
    const { d, home } = deps();
    const file = join(home, '.config', 'hoike-runner', 'secrets.json');
    await runSecretsCommand(['set', 'owner_email'], { ...d, ask: async () => 'owner@books.test' });
    writeFileSync(file, JSON.stringify({ owner_email: 'owner@books.test', owner_password: { value: 'an-old-value-1', origins: ['https://books.test'] } }), { mode: 0o644 });
    expect(await runSecretsCommand(['set', 'owner_password'], d)).toBe(0);
    expect(readdirSync(join(file, '..'))).toEqual(['secrets.json']);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ owner_email: 'owner@books.test', owner_password: { value: VALUE, origins: ['https://books.test'] } });
  });

  it('with no --site, names the app’s own address and the command that adds a sign-in page; with a site, or one kept from before, it does not', async () => {
    const { d, out, home } = deps({ apps: () => ['http://localhost:3000/', 'http://localhost:3000'] });
    expect(await runSecretsCommand(['set', 'owner_password'], d)).toBe(0);
    expect(out()).toContain('will only be typed on your app’s own address (http://localhost:3000).');
    expect(out()).toContain('hoike-runner secrets set owner_password --site https://login.example.com');
    const withSite = deps({ env: { HOME: home }, apps: () => ['http://localhost:3000'] });
    expect(await runSecretsCommand(['set', 'owner_password', '--site', 'https://login.books.test'], withSite.d)).toBe(0);
    expect(withSite.out()).not.toContain('No --site');
    const again = deps({ env: { HOME: home } });
    expect(await runSecretsCommand(['set', 'owner_password'], again.d)).toBe(0);
    expect(again.out()).not.toContain('No --site');
  });

  it('uses HOIKE_SECRETS_FILE when it is set', async () => {
    const dir = scratch();
    const file = join(dir, 'mine.json');
    const { d } = deps({ env: { HOME: scratch(), HOIKE_SECRETS_FILE: file } });
    expect(await runSecretsCommand(['set', 'admin_password'], d)).toBe(0);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(secretsFileOf(d.env)).toEqual({ path: file, ownFolder: false });
  });

  it('refuses, saying no value, when the two do not match, the value is too short, or the name is not a name; and writes nothing', async () => {
    for (const [argv, answers, why] of [
      [['set', 'owner_password'], [VALUE, `${VALUE}x`], /didn’t match/],
      [['set', 'owner_password'], ['abc', 'abc'], /shorter than/],
      [['set', 'Owner-Password'], [VALUE, VALUE], /not a secret name/],
      [['set'], [VALUE, VALUE], /usage/],
      [['set', 'owner_password'], [undefined], /Nothing was saved/],
    ] as const) {
      const { d, out, home } = deps({ answers: [...answers] });
      expect(await runSecretsCommand([...argv], d)).not.toBe(0);
      expect(out()).toMatch(why);
      for (const a of answers) if (a !== undefined) expect(out()).not.toContain(a);
      expect(() => statSync(join(home, '.config', 'hoike-runner', 'secrets.json'))).toThrow();
    }
  });

  it('takes no value from a pipe or the command line: a person types it at the prompt (Q3)', async () => {
    const piped = deps({ interactive: false });
    expect(await runSecretsCommand(['set', 'owner_password'], piped.d)).toBe(2);
    expect(piped.asked).toEqual([]);
    expect(piped.out()).toMatchInlineSnapshot(`"hoike-runner secrets set asks for the value at a prompt that doesn’t show it. Run it in a terminal and type the value there: it never takes one from a pipe or the command line."`);
    const inline = deps();
    expect(await runSecretsCommand(['set', 'owner_password', VALUE], inline.d)).toBe(2);
    expect(inline.out()).not.toContain(VALUE);
    expect(inline.asked).toEqual([]);
  });

  it('a file it cannot read is not overwritten, and the message quotes nothing of it', async () => {
    const { d, out, home } = deps();
    const file = join(home, '.config', 'hoike-runner', 'secrets.json');
    await runSecretsCommand(['set', 'owner_email'], { ...d, ask: async () => 'owner@books.test' });
    writeFileSync(file, `{"owner_email": "${VALUE}",`);
    expect(await runSecretsCommand(['set', 'owner_password'], d)).toBe(78);
    expect(out()).toMatch(/not valid JSON/);
    expect(out()).not.toContain(VALUE);
    expect(readFileSync(file, 'utf8')).toBe(`{"owner_email": "${VALUE}",`);
  });

  it('setSecret on its own: the value is in the file and nowhere in what it returns', () => {
    const file = join(scratch(), 'deep', 'secrets.json');
    const r = setSecret({ path: file, ownFolder: true }, 'owner_password', VALUE);
    expect(JSON.stringify(r)).not.toContain(VALUE);
    expect(statSync(file).mode & 0o777).toBe(0o600);
  });
});

describe('secrets list', () => {
  it('says names only, from the file and the environment, and which roles need which', async () => {
    const { d, out, home } = deps({ env: { HOME: scratch(), HOIKE_SECRET_ADMIN_EMAIL: 'admin@books.test' } });
    setSecret(secretsFileOf(d.env)!, 'owner_password', VALUE);
    const needs = async () => [{ product: 'books', role: 'owner', roleName: 'Owner', names: ['owner_email', 'owner_password'] }, { product: 'books', role: 'admin', roleName: 'Admin', names: ['admin_email'] }];
    expect(await runSecretsCommand(['list'], { ...d, needs })).toBe(0);
    expect(out()).not.toContain(VALUE);
    expect(out()).not.toContain('admin@books.test');
    expect(out().replaceAll(home, '~')).toMatchInlineSnapshot(`
      "admin_email     (environment)  on your app’s own sites  needed by Admin (books)
      owner_password  (file)         on your app’s own sites  needed by Owner (books)
      Missing: owner_email, needed by Owner (books). Run hoike-runner secrets set owner_email and type the value at the prompt."
    `);
  });

  it('with nothing set and nobody to ask, says so', async () => {
    const { d, out } = deps();
    expect(await runSecretsCommand(['list'], d)).toBe(0);
    expect(out()).toMatchInlineSnapshot(`"No secrets yet. Add one with hoike-runner secrets set <name>, as in hoike-runner secrets set owner_password."`);
  });
});

describe('secrets and products', () => {
  const books = { key: 'books', id: 'prod_books' };
  const ledger = { key: 'ledger', id: 'prod_ledger' };
  const fileOf = (home: string): Record<string, unknown> => JSON.parse(readFileSync(join(home, '.config', 'hoike-runner', 'secrets.json'), 'utf8')) as Record<string, unknown>;

  it('a secret set is for the products this computer was set up for, or those named with --product', async () => {
    const all = deps({ products: () => [books, ledger] });
    expect(await runSecretsCommand(['set', 'owner_password'], all.d)).toBe(0);
    expect(fileOf(all.home)).toEqual({ owner_password: { value: VALUE, products: ['prod_books', 'prod_ledger'] } });
    expect(all.out()).toContain('It is for books, ledger only.');
    const one = deps({ products: () => [books, ledger] });
    expect(await runSecretsCommand(['set', 'owner_password', '--product', 'ledger'], one.d)).toBe(0);
    expect(fileOf(one.home)).toEqual({ owner_password: { value: VALUE, products: ['prod_ledger'] } });
    expect(loadSecrets({ HOME: one.home }).get('owner_password')?.products).toEqual(['prod_ledger']);
    // Named for a value already there: kept to that product, not asked for again.
    const narrowed = deps({ env: { HOME: all.home }, products: () => [books, ledger], answers: [] });
    expect(await runSecretsCommand(['set', 'owner_password', '--product', 'books'], narrowed.d)).toBe(0);
    expect(narrowed.asked).toEqual([]);
    expect(fileOf(all.home)).toEqual({ owner_password: { value: VALUE, products: ['prod_books'] } });
  });

  it('a product this computer was not set up for is refused, and nothing is saved', async () => {
    const { d, out, home, asked } = deps({ products: () => [books] });
    expect(await runSecretsCommand(['set', 'owner_password', '--product', 'payroll'], d)).toBe(2);
    expect(out()).toContain('payroll is not a product this computer was set up for (books)');
    expect(asked).toEqual([]);
    expect(() => statSync(join(home, '.config', 'hoike-runner', 'secrets.json'))).toThrow();
  });

  it('a setup from before ids were kept: the secret is for every product, and that is said', async () => {
    const { d, out, home } = deps({ products: () => [{ key: 'books' }] });
    expect(await runSecretsCommand(['set', 'owner_password'], d)).toBe(0);
    expect(fileOf(home)).toEqual({ owner_password: VALUE });
    expect(out()).toContain('Run hoike-runner setup again for books');
  });

  it('list says which products each is for, and that one with none is for every product here', async () => {
    const { d, out, home } = deps({ products: () => [books, ledger] });
    setSecret(secretsFileOf(d.env)!, 'owner_password', VALUE, undefined, ['prod_ledger']);
    setSecret(secretsFileOf(d.env)!, 'owner_email', 'owner@books.test');
    expect(await runSecretsCommand(['list'], d)).toBe(0);
    expect(out().replaceAll(home, '~')).toMatchInlineSnapshot(`
      "owner_email     (file)  on your app’s own sites, for every product on this computer
      owner_password  (file)  on your app’s own sites, for ledger only"
    `);
  });
});

describe('secrets and environments', () => {
  const staging = { id: 'env_1', name: 'Staging' };
  const local = { id: 'env_2', name: 'Local' };
  const need = (environment: { id: string; name: string }, product = 'books') => ({ product, role: 'owner', roleName: 'Owner', names: ['owner_password'], environment });
  const needs = async () => [need(staging), need(local)];
  const fileOf = (home: string): Record<string, unknown> => JSON.parse(readFileSync(join(home, '.config', 'hoike-runner', 'secrets.json'), 'utf8')) as Record<string, unknown>;

  it('a value set for an environment is kept beside the one for any, and unset alone', async () => {
    const { d, out, home } = deps({ needs, answers: [VALUE, VALUE, 'staging-pass-1', 'staging-pass-1'] });
    expect(await runSecretsCommand(['set', 'owner_password'], d)).toBe(0);
    expect(await runSecretsCommand(['set', 'owner_password', '--environment', 'Staging'], d)).toBe(0);
    expect(fileOf(home)).toEqual({ owner_password: VALUE, 'owner_password@env_1': 'staging-pass-1' });
    expect(out()).toContain('It is for the environment Staging only.');
    expect(await runSecretsCommand(['list'], d)).toBe(0);
    expect(out()).toMatch(/owner_password for Staging +\(file\)/);
    expect(out()).not.toContain('staging-pass-1');
    expect(await runSecretsCommand(['unset', 'owner_password', '--environment', 'Staging'], d)).toBe(0);
    expect(fileOf(home)).toEqual({ owner_password: VALUE });
  });

  it('an environment Hoʻike doesn’t name, or two products both name, is refused with nothing saved', async () => {
    const unknown = deps({ needs });
    expect(await runSecretsCommand(['set', 'owner_password', '--environment', 'Preview'], unknown.d)).toBe(2);
    expect(unknown.out()).toContain('Preview is not an environment');
    expect(unknown.out()).toContain('Staging, Local');
    const two = deps({ needs: async () => [need(staging), need({ id: 'env_9', name: 'Staging' }, 'ledger')] });
    expect(await runSecretsCommand(['set', 'owner_password', '--environment', 'Staging'], two.d)).toBe(2);
    expect(two.out()).toContain('--product');
    expect([...unknown.asked, ...two.asked]).toEqual([]);
  });

  it('what is missing is said for each environment, and a value for any environment serves them all', () => {
    const both = [need(staging), need(local)];
    expect(missingSecrets(both, { names: () => ['owner_password@env_1'] })).toEqual([
      'Missing: owner_password for Local, needed by Owner (books). Run hoike-runner secrets set owner_password --environment Local and type the value at the prompt.',
    ]);
    expect(missingSecrets(both, { names: () => ['owner_password'] })).toEqual([]);
    expect(missingSecrets(both, { names: () => [] })).toEqual([
      'Missing: owner_password, needed by Owner (books). Run hoike-runner secrets set owner_password and type the value at the prompt.',
    ]);
  });
});

describe('missing secrets at start', () => {
  it('names what the roles need and the runner lacks, and nothing else', () => {
    const store = loadSecrets({ HOIKE_SECRET_OWNER_EMAIL: 'owner@books.test' });
    const lines = missingSecrets([{ product: 'books', role: 'owner', roleName: 'Owner', names: ['owner_email', 'owner_password'] }], store);
    expect(lines).toMatchInlineSnapshot(`
      [
        "Missing: owner_password, needed by Owner (books). Run hoike-runner secrets set owner_password and type the value at the prompt.",
      ]
    `);
    expect(lines.join()).not.toContain('owner@books.test');
    expect(missingSecrets([{ product: 'books', role: 'owner', roleName: 'Owner', names: ['owner_email'] }], store)).toEqual([]);
  });
});
