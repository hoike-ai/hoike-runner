import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it } from 'vitest';
import type { SignInNeed } from '../contract/index.js';
import { FixtureDriver } from '../core/driver.js';
import type { EngineEvent } from '../core/types.js';
import { cannotSignIn } from '../session/sign-in.js';
import { engine, stepCtx } from '../steps/test-kit.js';
import { askShown, runSecretsCommand, setSecret, unconfirmedSites, type SecretsCommandDeps } from './command.js';
import { withNamedSecrets } from './named-secrets.js';
import { SecretsError, loadSecrets, secretStoreOf, secretsAt } from './store.js';
import { saysYes } from './test-kit.js';

// Where a customer's own runner types a value: on the sites a person confirmed for it on this computer, and on a Local or Test environment on those Hoʻike accepts without one. An
// environment's address and a recipe's sites are Hoʻike's to send and anyone may change them, so neither is ever enough: a job that needs any other site ends before a browser opens.

const PASSWORD = 'correct-horse-battery';
const EMAIL = 'admin@books.test';
const SITE = 'https://books.test';
const IDP = 'https://login.books-idp.test';
const EVIL = 'https://collect.evil.test';

const dirs: string[] = [];
const scratch = (): string => { const d = mkdtempSync(join(tmpdir(), 'hoike-sites-')); dirs.push(d); return d; };
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

/** Types `{{secret.admin_password}}` on a password field at `url`, with the browser allowed on `allowed`. */
async function typeOn(url: string, opts: { secrets: ReturnType<typeof secretStoreOf>; allowed: string[] }) {
  const inner = new FixtureDriver({ start: 'x', states: [{ sig: 'x', url: `${url}/login`, text: [], elements: [{ ref: '@e1', role: 'textbox', name: 'Password' }] }], transitions: [], results: { 'attr @e1 type': 'password' } });
  const sent: EngineEvent[] = [];
  const real = inner.dispatch.bind(inner);
  inner.dispatch = async (e) => { sent.push(e); await real(e); };
  const d = withNamedSecrets(inner, { secrets: opts.secrets, allowedOrigins: () => opts.allowed });
  const o = await engine().execute({ event: { kind: 'fill', payload: '{{secret.admin_password}}' }, targetName: 'Password' }, stepCtx(d));
  return { o, typed: sent.some((e) => e.payload === PASSWORD) };
}

describe('where a value is typed', () => {
  it('only on a site confirmed for it, though the browser may go to others; and there only when the job may go there', async () => {
    const secrets = secretStoreOf({ admin_password: { value: PASSWORD, origins: [SITE, IDP] } });
    expect((await typeOn(SITE, { secrets, allowed: [SITE, EVIL] })).typed).toBe(true);
    const evil = await typeOn(EVIL, { secrets, allowed: [SITE, EVIL] });
    expect([evil.typed, evil.o.status]).toEqual([false, 'fail']);
    expect((await typeOn(IDP, { secrets, allowed: [SITE] })).typed).toBe(false);
  });

  it('one nobody confirmed a site for is typed nowhere, the app’s own address included; so is one from a runner before this', async () => {
    for (const entry of [PASSWORD, { value: PASSWORD }, { value: PASSWORD, sites: [IDP] }]) {
      for (const at of [SITE, IDP]) expect((await typeOn(at, { secrets: secretStoreOf({ admin_password: entry }), allowed: [SITE, IDP] })).typed).toBe(false);
    }
  });

  it('values given as variables are typed on the sites HOIKE_SECRETS_SITES lists, and nowhere without it', () => {
    const env = { HOIKE_SECRET_ADMIN_PASSWORD: PASSWORD };
    expect(loadSecrets(env).get('admin_password')?.origins).toBeUndefined();
    expect(loadSecrets({ ...env, HOIKE_SECRETS_SITES: `${SITE}/ ${IDP}` }).get('admin_password')?.origins).toEqual([SITE, IDP]);
    expect(() => loadSecrets({ ...env, HOIKE_SECRETS_SITES: `${SITE}/login` })).toThrow(SecretsError);
  });
});

describe('a job that needs a site nobody confirmed', () => {
  const signIn = (origins: string[], opens?: string) => ({
    how: 'recipe' as const, role: 'admin', origins, doneWhen: [{ kind: 'text' as const, contains: 'Hello' }],
    steps: [...(opens !== undefined ? [{ event: { kind: 'navigate' as const, payload: opens } }] : []), { event: { kind: 'fill' as const, payload: '{{secret.admin_email}}' }, targetName: 'Email' }, { event: { kind: 'fill' as const, payload: '{{secret.admin_password}}' }, targetName: 'Password' }],
  });
  const target = { baseUrl: `${SITE}/shop` };
  const held = (...origins: string[]) => secretStoreOf({ admin_email: { value: EMAIL, origins }, admin_password: { value: PASSWORD, origins } });

  it('is refused by a customer’s runner with the site and the one command, whether the recipe or the address is new', () => {
    expect(cannotSignIn({ signIn: signIn([EVIL]), target }, 'customer', held(SITE), { product: 'books' })).toBe(
      `this runner may not type admin_email or admin_password on ${EVIL}: nobody confirmed that site for them on its computer. Check with whoever set up sign-in that it is yours. `
      + 'Then run there: hoike-runner secrets confirm --role admin --product books');
    const moved = cannotSignIn({ signIn: signIn([]), target: { baseUrl: EVIL } }, 'customer', held(SITE), { product: 'books' });
    expect(moved).toContain(`on ${EVIL}: nobody confirmed that site`);
    expect(moved).toContain('hoike-runner secrets confirm --role admin --product books');
    // A site a step opens and the recipe doesn't list counts too.
    expect(cannotSignIn({ signIn: signIn([], `${EVIL}/login`), target }, 'customer', held(SITE))).toContain(EVIL);
  });

  it('is refused by Hoʻike’s own runner too: it holds the sites with the values', () => {
    expect(cannotSignIn({ signIn: signIn([]), target: { baseUrl: EVIL } }, 'hosted', held(SITE))).toMatch(/collect\.evil\.test: nobody confirmed that site.*An Admin confirms it on the environment’s Test accounts tab/);
    expect(cannotSignIn({ signIn: signIn([IDP]), target }, 'hosted', held(SITE))).toContain(IDP);
    expect(cannotSignIn({ signIn: signIn([IDP]), target }, 'hosted', held(SITE, IDP))).toBeUndefined();
  });

  it('signs in once every value is confirmed for every site; one that isn’t is enough to refuse', () => {
    expect(cannotSignIn({ signIn: signIn([IDP]), target }, 'customer', held(SITE, IDP))).toBeUndefined();
    const one = secretStoreOf({ admin_email: { value: EMAIL, origins: [SITE, IDP] }, admin_password: { value: PASSWORD, origins: [SITE] } });
    expect(cannotSignIn({ signIn: signIn([IDP]), target }, 'customer', one)).toContain(`may not type admin_password on ${IDP}`);
  });

  describe('and Hoʻike accepts it, on a Local or Test environment', () => {
    const LIVE = 'https://www.books.test';
    const accepted = { sites: [SITE, IDP], production: [LIVE] };
    const why = (entries: Parameters<typeof secretStoreOf>[0], over: { accepted?: typeof accepted | undefined; origins?: string[] } = {}): string | undefined =>
      cannotSignIn({ signIn: signIn(over.origins ?? [IDP]), target }, 'customer', secretsAt(secretStoreOf(entries), { product: 'prod_books', environment: 'env_1', accepted: 'accepted' in over ? over.accepted : accepted }), { product: 'books' });
    const both = (e: object, at = '') => ({ [`admin_email${at}`]: { value: EMAIL, ...e }, [`admin_password${at}`]: { value: PASSWORD, ...e } });

    it('a role set up by a runner from before signs in as it is, with no new step for a person', () => {
      // Kept as text, as a value with no sites, and with the one site a person allowed by name then.
      expect(why({ admin_email: EMAIL, admin_password: PASSWORD })).toBeUndefined();
      expect(why(both({ products: ['prod_books'] }))).toBeUndefined();
      const other = 'https://sso.partner.test';
      expect(why(both({ sites: [other], products: ['prod_books'] }), { origins: [IDP, other] })).toBeUndefined();
      // The same values where Hoʻike accepts nothing, as on Production, still wait for a person.
      expect(why({ admin_email: EMAIL, admin_password: PASSWORD }, { accepted: undefined })).toContain('hoike-runner secrets confirm --role admin --product books');
    });

    it('the threat: a site it doesn’t accept gets no value, whoever named it', () => {
      expect(why(both({}, '@env_1'), { origins: [IDP, EVIL] })).toContain(`on ${EVIL}: nobody confirmed that site`);
    });

    it('a value that Production or another product uses too is typed there only after a person’s yes; the environment’s own isn’t held up by it', () => {
      expect(why(both({ origins: [LIVE], products: ['prod_books'] }))).toContain(`on ${SITE} or ${IDP}`);
      expect(why(both({ products: ['prod_books', 'prod_payroll'] }))).toContain(`on ${SITE} or ${IDP}`);
      expect(why({ ...both({ origins: [LIVE], products: ['prod_books'] }), ...both({}, '@env_1') })).toBeUndefined();
    });

    it('is typed there at the keystroke, and `list`, the start and `confirm` ask nothing about it', async () => {
      const at = secretsAt(secretStoreOf({ admin_password: PASSWORD }), { product: 'prod_books', environment: 'env_1', accepted });
      expect((await typeOn(IDP, { secrets: at, allowed: [SITE, IDP, EVIL] })).typed).toBe(true);
      expect((await typeOn(EVIL, { secrets: at, allowed: [SITE, IDP, EVIL] })).typed).toBe(false);
      const needs = [need({ accepted })];
      const home = scratch();
      setSecret({ path: fileIn(home), ownFolder: true }, 'admin_email', EMAIL);
      setSecret({ path: fileIn(home), ownFolder: true }, 'admin_password', PASSWORD);
      expect(unconfirmedSites(needs, loadSecrets({ HOME: home }))).toEqual([]);
      const before = readIn(home);
      const t = terminal({ home, needs });
      expect(await runSecretsCommand(['confirm', ...ROLE], t.d)).toBe(0);
      expect(t.order).toEqual(['Nothing new to confirm for Admin.']);
      expect(readIn(home)).toEqual(before);
      // The runner can still read what it left.
      expect(loadSecrets({ HOME: home }).names()).toEqual(['admin_email', 'admin_password']);
    });
  });

  it('never puts a role or a product that isn’t one plain word in the line', () => {
    const said = cannotSignIn({ signIn: { ...signIn([]), role: 'admin; rm -rf ~' }, target }, 'customer', held(IDP), { product: '$(id)' })!;
    expect(said).toContain('hoike-runner secrets confirm --role <role> --product <key>');
    expect(said).not.toMatch(/rm -rf|\$\(id\)/);
  });
});

const staging = { id: 'env_1', name: 'Staging', production: false };
const need = (over: Partial<SignInNeed> = {}): SignInNeed => ({ product: 'books', role: 'admin', roleName: 'Admin', names: ['admin_email', 'admin_password'], environment: staging, addresses: [{ site: SITE, main: true }], sites: [IDP], ...over });
const ROLE = ['--role', 'admin', '--product', 'books'];
const fileIn = (home: string): string => join(home, '.config', 'hoike-runner', 'secrets.json');
const readIn = (home: string): Record<string, unknown> => (existsSync(fileIn(home)) ? JSON.parse(readFileSync(fileIn(home), 'utf8')) as Record<string, unknown> : {});

function terminal(o: { home?: string; needs?: SignInNeed[]; answers?: Array<string | undefined>; confirm?: (p: string) => Promise<string | undefined>; over?: Partial<SecretsCommandDeps> } = {}) {
  const home = o.home ?? scratch();
  const said: string[] = [];
  const order: string[] = [];
  const answers = [...(o.answers ?? [EMAIL, EMAIL, PASSWORD, PASSWORD])];
  const d: SecretsCommandDeps = {
    env: { HOME: home }, say: (l) => { said.push(l); order.push(l); }, interactive: true, products: () => [{ key: 'books', id: 'prod_books' }], needs: async () => o.needs ?? [need()],
    ask: async (p) => { order.push(p); return answers.shift(); }, confirm: async (p) => { order.push(p); return (o.confirm ?? saysYes())(p); }, ...o.over,
  };
  return { d, home, order, out: () => said.join('\n'), asked: () => order.filter((l) => l.includes('not shown') || l.startsWith('Type it again')) };
}

describe('secrets set --role', () => {
  it('more than 50 sites are saved and read back, all of them', async () => {
    const many = Array.from({ length: 120 }, (_, i) => `https://idp${String(i)}.books.test`);
    const t = terminal({ needs: [need({ sites: many })] });
    expect(await runSecretsCommand(['set', ...ROLE], t.d)).toBe(0);
    const { origins } = readIn(t.home)['admin_password'] as { origins: string[] };
    expect([...origins].sort()).toEqual([SITE, ...many].sort());
    const again = terminal({ home: t.home, needs: [need({ sites: many })] });
    await runSecretsCommand(['confirm', ...ROLE], again.d);
    expect(again.asked()).toEqual([]);
    expect(again.out()).not.toMatch(/New for Admin/);
  });

  it('says what each site is: only a main address is “your app”, and another address says who added it and when', async () => {
    const added = (by: 'agent' | 'person') => ({ by, at: Date.parse('2026-12-20T12:00:00Z') });
    const t = terminal({ confirm: async () => 'n', needs: [need({ addresses: [{ site: SITE, main: true }, { site: IDP, main: false, added: added('agent') }, { site: EVIL, main: false, added: added('person') }, { site: 'https://new.books.test', main: false }] })] });
    await runSecretsCommand(['set', ...ROLE], t.d);
    expect(t.order.filter((l) => l.startsWith('  '))).toEqual([
      `  ${SITE}  your app (Staging)`, `  ${IDP}  another address of Staging, added by an agent on December 20, 2026; sign-in site from Admin’s saved steps`,
      `  ${EVIL}  another address of Staging, added by a person on December 20, 2026`, '  https://new.books.test  another address of Staging',
    ]);
  });

  it('shows every site the role signs in on and asks, then takes each value hidden, and ties them to exactly those', async () => {
    const t = terminal();
    expect(await runSecretsCommand(['set', ...ROLE], t.d)).toBe(0);
    expect(t.order).toEqual([
      'Admin signs in to books with admin_email, admin_password, on:', `  ${SITE}  your app (Staging)`, `  ${IDP}  sign-in site from Admin’s saved steps`,
      'Check that each one is your own app or your own sign-in page. If you don’t know one, open it yourself first.', 'Type these values there, and nowhere else? [y/N] ',
      'admin_email (not shown): ', 'Type it again: ', 'admin_password (not shown): ', 'Type it again: ', expect.stringMatching(/^Saved admin_email, admin_password in /),
    ]);
    expect(readIn(t.home)).toEqual({ admin_email: { value: EMAIL, origins: [SITE, IDP], products: ['prod_books'] }, admin_password: { value: PASSWORD, origins: [SITE, IDP], products: ['prod_books'] } });
    expect(t.out()).not.toContain(PASSWORD);
  });

  it('N, nothing, or anything but yes takes no value and saves nothing', async () => {
    for (const answer of ['N', '', 'yep', undefined]) {
      const t = terminal({ confirm: async () => answer });
      expect(await runSecretsCommand(['set', ...ROLE], t.d), String(answer)).toBe(1);
      expect(t.asked()).toEqual([]);
      expect(t.out()).toContain('Nothing was saved');
      expect(readIn(t.home)).toEqual({});
    }
  });

  it('there is no --site, and nothing is taken from a pipe or the command line', async () => {
    for (const [args, over] of [[['set', ...ROLE, '--site', EVIL], {}], [['set', 'admin_password', '--site', EVIL], {}], [['set', ...ROLE], { interactive: false }], [['set', 'admin_password', PASSWORD], {}], [['set', PASSWORD, ...ROLE], {}], [['confirm', ...ROLE], { interactive: false }]] as const) {
      const t = terminal({ over });
      expect(await runSecretsCommand([...args], t.d), args.join(' ')).toBe(2);
      expect(t.order.filter((l) => l.endsWith(': ') || l.endsWith('[y/N] '))).toEqual([]);
      expect(t.out()).not.toContain(PASSWORD);
      expect(readIn(t.home)).toEqual({});
    }
  });

  it('Hoʻike not answering, a role with no steps, or a product not set up here is an error, and nothing is asked', async () => {
    const down = terminal({ over: { needs: async () => { throw new Error('down'); } } });
    expect(await runSecretsCommand(['set', ...ROLE], down.d)).toBe(78);
    const none = terminal({ needs: [] });
    expect(await runSecretsCommand(['set', ...ROLE], none.d)).toBe(1);
    const other = terminal();
    expect(await runSecretsCommand(['set', '--role', 'admin', '--product', 'payroll'], other.d)).toBe(2);
    for (const t of [down, none, other]) { expect(t.asked()).toEqual([]); expect(readIn(t.home)).toEqual({}); }
  });

  it('one that is there may be kept with Enter, and still gets the sites just confirmed', async () => {
    const t = terminal();
    await runSecretsCommand(['set', ...ROLE], t.d);
    const again = terminal({ home: t.home, needs: [need({ addresses: [{ site: 'https://new.books.test', main: true }], sites: [] })], answers: ['', 'another-password-1', 'another-password-1'] });
    expect(await runSecretsCommand(['set', ...ROLE], again.d)).toBe(0);
    expect(readIn(t.home)).toMatchObject({ admin_email: { value: EMAIL, origins: ['https://new.books.test'] }, admin_password: { value: 'another-password-1', origins: ['https://new.books.test'] } });
  });

  it('words from Hoʻike can’t move the terminal’s cursor to hide a site', async () => {
    const t = terminal({ needs: [need({ roleName: 'Admin\u001b[2K\r', environment: { ...staging, name: 'Staging\u001b[1A\u202e' } })] });
    expect(await runSecretsCommand(['set', ...ROLE], t.d)).toBe(0);
    // eslint-disable-next-line no-control-regex
    expect(t.order.join('')).not.toMatch(/[\u0000-\u001f\u202e]/);
  });
});

describe('secrets set <name>', () => {
  it('takes the sites of the roles that sign in with it, asks for others, and ties the value to them', async () => {
    const more = ['http://not a site', 'https://sso.books.test/', ''];
    const t = terminal({ answers: [PASSWORD, PASSWORD], confirm: async (p) => (p.endsWith('[y/N] ') ? 'y' : more.shift()) });
    expect(await runSecretsCommand(['set', 'admin_password'], t.d)).toBe(0);
    expect(readIn(t.home)).toEqual({ admin_password: { value: PASSWORD, origins: [SITE, IDP, 'https://sso.books.test'], products: ['prod_books'] } });
  });

  it('for a name no role signs in with yet: the app’s own addresses, or the one setup recorded', async () => {
    const t = terminal({ answers: [PASSWORD, PASSWORD] });
    expect(await runSecretsCommand(['set', 'lockout_password'], t.d)).toBe(0);
    expect(readIn(t.home)).toMatchObject({ lockout_password: { origins: [SITE] } });
    const early = terminal({ needs: [], answers: [PASSWORD, PASSWORD], over: { products: () => [{ key: 'books', id: 'prod_books', app: 'http://localhost:3000/' }] } });
    expect(await runSecretsCommand(['set', 'admin_password'], early.d)).toBe(0);
    expect(readIn(early.home)).toMatchObject({ admin_password: { origins: ['http://localhost:3000'] } });
  });
});

describe('secrets confirm', () => {
  const NEW = 'https://new.books.test';
  const saved = async (): Promise<string> => { const t = terminal(); expect(await runSecretsCommand(['set', ...ROLE], t.d)).toBe(0); return t.home; };
  const secretsOf = (home: string) => loadSecrets({ HOME: home });

  it('after an address changed: shows only the new site, asks, and on a yes the values may be typed there too', async () => {
    const home = await saved();
    const changed = [need({ addresses: [{ site: NEW, main: true }] })];
    expect(unconfirmedSites(changed, secretsOf(home))).toEqual([`Not confirmed: Admin (books) can’t sign in on ${NEW} until you say those sites are yours. Run hoike-runner secrets confirm --role admin --product books`]);
    const t = terminal({ home, needs: changed });
    expect(await runSecretsCommand(['confirm', ...ROLE], t.d)).toBe(0);
    expect(t.order).toEqual(['New for Admin:', `  ${NEW}  your app (Staging)`, 'Check that each one is your own app or your own sign-in page. If you don’t know one, open it yourself first.',
      'Type admin_email, admin_password there too? [y/N] ', expect.stringContaining(`may now be typed on ${NEW} too`)]);
    expect(t.asked()).toEqual([]);
    expect(secretsOf(home).get('admin_password')).toMatchObject({ value: PASSWORD, origins: [SITE, IDP, NEW] });
    expect(unconfirmedSites(changed, secretsOf(home))).toEqual([]);
    const again = terminal({ home, needs: changed });
    expect(await runSecretsCommand(['confirm', ...ROLE], again.d)).toBe(0);
    expect(again.order).toEqual(['Nothing new to confirm for Admin.']);
  });

  it('a no changes nothing', async () => {
    const home = await saved();
    const before = readIn(home);
    const t = terminal({ home, needs: [need({ addresses: [{ site: EVIL, main: true }] })], confirm: async () => 'n' });
    expect(await runSecretsCommand(['confirm', ...ROLE], t.d)).toBe(1);
    expect(readIn(home)).toEqual(before);
  });

  it('a value from before sites were confirmed is shown the app’s address; one allowed a site by name keeps it', async () => {
    const home = scratch();
    setSecret({ path: fileIn(home), ownFolder: true }, 'admin_email', EMAIL);
    writeFileSync(fileIn(home), JSON.stringify({ admin_email: EMAIL, admin_password: { value: PASSWORD, sites: [IDP] } }), { mode: 0o600 });
    const t = terminal({ home });
    expect(await runSecretsCommand(['confirm', ...ROLE], t.d)).toBe(0);
    expect(readIn(home)).toEqual({ admin_email: { value: EMAIL, origins: [SITE, IDP] }, admin_password: { value: PASSWORD, origins: [IDP, SITE] } });
  });

  it('a value of one environment and the plain one each get their own environment’s sites', async () => {
    const home = scratch();
    setSecret({ path: fileIn(home), ownFolder: true }, 'pw', PASSWORD);
    setSecret({ path: fileIn(home), ownFolder: true }, 'pw@env_1', PASSWORD);
    const needs = [need({ names: ['pw'], sites: [] }), need({ names: ['pw'], sites: [], environment: { id: 'env_2', name: 'Local', production: false }, addresses: [{ site: 'http://localhost:3000', main: true }] })];
    expect(await runSecretsCommand(['confirm', ...ROLE], terminal({ home, needs }).d)).toBe(0);
    expect(readIn(home)).toMatchObject({ pw: { origins: ['http://localhost:3000'] }, 'pw@env_1': { origins: [SITE] } });
  });

  it('a value that isn’t saved here, or comes from a variable, is said, with what to do', async () => {
    const absent = terminal();
    expect(await runSecretsCommand(['confirm', ...ROLE], absent.d)).toBe(1);
    expect(absent.out()).toContain('hoike-runner secrets set --role admin --product books');
    const env = terminal();
    env.d.env = { ...env.d.env, HOIKE_SECRET_ADMIN_EMAIL: EMAIL };
    expect(await runSecretsCommand(['confirm', ...ROLE], env.d)).toBe(1);
    expect(env.out()).toContain('HOIKE_SECRETS_SITES');
  });
});

describe('the yes at a real terminal', () => {
  it('shows what was typed; Ctrl+C is a no', async () => {
    for (const [typed, code] of [['y\r', 0], ['\r', 1], ['\u0003', 1]] as const) {
      const input = Object.assign(new PassThrough(), { isTTY: true, isRaw: false, setRawMode(on: boolean) { this.isRaw = on; return this; } }) as unknown as NodeJS.ReadStream;
      const output = { write: (text: string) => { if (text.endsWith('[y/N] ')) queueMicrotask(() => { (input as unknown as PassThrough).write(typed); }); return true; } } as unknown as NodeJS.WriteStream;
      expect(await runSecretsCommand(['set', ...ROLE], terminal({ confirm: (p) => askShown(p, input, output) }).d), JSON.stringify(typed)).toBe(code);
    }
  });
});

describe('a secrets file named by HOIKE_SECRETS_FILE', () => {
  it('is refused when others may read or change it, and says so by its path only', () => {
    const dir = scratch();
    const file = join(dir, 's.json');
    writeFileSync(file, JSON.stringify({ admin_password: PASSWORD }), { mode: 0o600 });
    expect(loadSecrets({ HOIKE_SECRETS_FILE: file }).names()).toEqual(['admin_password']);
    for (const mode of [0o644, 0o620, 0o606]) {
      chmodSync(file, mode);
      let message = '';
      try { loadSecrets({ HOIKE_SECRETS_FILE: file }); } catch (e) { expect(e).toBeInstanceOf(SecretsError); message = (e as Error).message; }
      expect(message).toBe(`The secrets file ${file} can be read or changed by other users. Make it readable by you only: chmod 600 ${file}`);
    }
  });

  it('secrets set refuses to write it in a folder others may change', async () => {
    const dir = scratch();
    chmodSync(dir, 0o777);
    const file = join(dir, 's.json');
    const said: string[] = [];
    const code = await runSecretsCommand(['set', 'admin_password'], { env: { HOIKE_SECRETS_FILE: file }, say: (l) => { said.push(l); }, interactive: true, ask: async () => PASSWORD, confirm: saysYes() });
    expect(code).toBe(78);
    expect(said.join('\n')).toBe(`The folder ${dir} can be changed by other users, so a secrets file there isn’t safe. Use a folder only you can change.`);
  });
});
