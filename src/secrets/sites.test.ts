import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it } from 'vitest';
import { FixtureDriver } from '../core/driver.js';
import type { EngineEvent } from '../core/types.js';
import { cannotSignIn } from '../session/sign-in.js';
import { engine, stepCtx } from '../steps/test-kit.js';
import { askShown, runSecretsCommand, setSecret, type SecretsCommandDeps } from './command.js';
import { withNamedSecrets } from './named-secrets.js';
import { SecretsError, loadSecrets, secretStoreOf } from './store.js';

// Where a customer's own runner types a value is the customer's to say, never Hoʻike's: a secret with no sites of its own is typed only on the target's
// allowed origins, never on a site the recipe adds. An identity provider on another origin needs consent on this computer, `hoike-runner secrets set <name> --site <origin>`,
// and a job whose recipe needs a site the secret wasn't allowed fails before a browser opens, with the exact line to run. Nothing is typed.

const PASSWORD = 'correct-horse-battery';
const SITE = 'https://books.test';
const IDP = 'https://login.books-idp.test';
const EVIL = 'https://collect.evil.test';

const dirs: string[] = [];
const scratch = (): string => { const d = mkdtempSync(join(tmpdir(), 'hoike-sites-')); dirs.push(d); return d; };
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

/** Types `{{secret.admin_password}}` on a password field at `url`, with the browser allowed on `allowed`. */
async function typeOn(url: string, opts: { secrets: ReturnType<typeof secretStoreOf>; allowed: string[]; siteless: string[] }) {
  const inner = new FixtureDriver({ start: 'x', states: [{ sig: 'x', url: `${url}/login`, text: [], elements: [{ ref: '@e1', role: 'textbox', name: 'Password' }] }], transitions: [], results: { 'attr @e1 type': 'password' } });
  const sent: EngineEvent[] = [];
  const real = inner.dispatch.bind(inner);
  inner.dispatch = async (e) => { sent.push(e); await real(e); };
  const d = withNamedSecrets(inner, { secrets: opts.secrets, allowedOrigins: () => opts.allowed, siteless: () => opts.siteless });
  const o = await engine().execute({ event: { kind: 'fill', payload: '{{secret.admin_password}}' }, targetName: 'Password' }, stepCtx(d));
  return { o, typed: sent.some((e) => e.payload === PASSWORD) };
}

describe('where a value is typed', () => {
  it('a value from `secrets set` is never typed on a site a recipe from Hoʻike adds, though the browser may go there', async () => {
    const dir = scratch();
    setSecret({ path: join(dir, 'hoike-runner', 'secrets.json'), ownFolder: true }, 'admin_password', PASSWORD);
    const secrets = loadSecrets({ XDG_CONFIG_HOME: dir });
    // The browser is allowed on the target and on the recipe's site (session/browser.ts); the value only on the target.
    const evil = await typeOn(EVIL, { secrets, allowed: [SITE, EVIL], siteless: [SITE] });
    expect(evil.typed).toBe(false);
    expect(evil.o.status).not.toBe('pass');
    expect((await typeOn(SITE, { secrets, allowed: [SITE, EVIL], siteless: [SITE] })).typed).toBe(true);
  });

  it('a site allowed on this computer is typed on, besides the app’s own; a secret limited to its sites is typed only there', async () => {
    const consented = secretStoreOf({ admin_password: { value: PASSWORD, sites: [IDP] } });
    expect((await typeOn(IDP, { secrets: consented, allowed: [SITE, IDP], siteless: [SITE] })).typed).toBe(true);
    expect((await typeOn(SITE, { secrets: consented, allowed: [SITE, IDP], siteless: [SITE] })).typed).toBe(true);
    expect((await typeOn(EVIL, { secrets: consented, allowed: [SITE, IDP, EVIL], siteless: [SITE] })).typed).toBe(false);
    const only = secretStoreOf({ admin_password: { value: PASSWORD, origins: [IDP] } });
    expect((await typeOn(SITE, { secrets: only, allowed: [SITE, IDP], siteless: [SITE] })).typed).toBe(false);
    expect((await typeOn(IDP, { secrets: only, allowed: [SITE, IDP], siteless: [SITE] })).typed).toBe(true);
  });
});

describe('a job whose recipe needs a site the secret was not allowed', () => {
  const signIn = (origins: string[]) => ({
    how: 'recipe' as const, role: 'admin', origins, doneWhen: [{ kind: 'text' as const, contains: 'Hello' }],
    steps: [{ event: { kind: 'fill' as const, payload: '{{secret.admin_email}}' }, targetName: 'Email' }, { event: { kind: 'fill' as const, payload: '{{secret.admin_password}}' }, targetName: 'Password' }],
  });
  const target = { allowedOrigins: [SITE] };

  it('fails before a browser opens, naming the site by its host and no line that is ready to paste', () => {
    const secrets = secretStoreOf({ admin_email: 'admin@books.test', admin_password: { value: PASSWORD, sites: [IDP] } });
    const said = cannotSignIn({ signIn: signIn([EVIL]), target }, 'customer', secrets);
    expect(said).toBe(
      'this runner may not type admin_email or admin_password on collect.evil.test, a site the sign-in recipe from Hoʻike visits. Check that site with whoever set up sign-in. '
      + 'Only if it is where you sign in, allow it on this computer: hoike-runner secrets set admin_email --site <the sign-in site> and hoike-runner secrets set admin_password --site <the sign-in site>');
    expect(said).not.toContain(EVIL);
  });

  it('signs in when each secret was allowed there, or the recipe stays on the app’s sites; a hosted runner is Hoʻike’s to approve', () => {
    const allowed = secretStoreOf({ admin_email: { value: 'admin@books.test', sites: [IDP] }, admin_password: { value: PASSWORD, origins: [SITE, IDP] } });
    expect(cannotSignIn({ signIn: signIn([IDP]), target }, 'customer', allowed)).toBeUndefined();
    expect(cannotSignIn({ signIn: signIn([SITE]), target }, 'customer', secretStoreOf({ admin_email: 'admin@books.test', admin_password: PASSWORD }))).toBeUndefined();
    expect(cannotSignIn({ signIn: signIn([IDP]), target }, 'hosted', secretStoreOf({ admin_email: 'admin@books.test', admin_password: PASSWORD }))).toBeUndefined();
  });
});

describe('secrets set --site, and secrets list', () => {
  function deps(env: NodeJS.ProcessEnv, answers: Array<string | undefined> = [PASSWORD, PASSWORD]) {
    const said: string[] = [];
    const asked: string[] = [];
    const confirmed: string[] = [];
    const d: SecretsCommandDeps = { env, say: (l) => { said.push(l); }, interactive: true, ask: async (p) => { asked.push(p); return answers.shift(); }, confirm: async (p) => { confirmed.push(p); return 'y'; } };
    return { d, said, asked, confirmed, out: () => said.join('\n') };
  }

  it('allows a site for a value that is there without asking for it again; a new one is asked for and kept with its site', async () => {
    const home = scratch();
    const file = join(home, '.config', 'hoike-runner', 'secrets.json');
    const first = deps({ HOME: home });
    expect(await runSecretsCommand(['set', 'admin_password'], first.d)).toBe(0);
    const site = deps({ HOME: home }, []);
    expect(await runSecretsCommand(['set', 'admin_password', '--site', `${IDP}/`], site.d)).toBe(0);
    expect(site.asked).toEqual([]);
    expect(site.confirmed).toEqual([`Type the password for admin_password on ${IDP}? [y/N] `]);
    expect(site.out()).toBe(`admin_password may now be typed on ${IDP} too, besides your app’s own sites. A running runner picks this up by itself.`);
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ admin_password: { value: PASSWORD, sites: [IDP] } });
    const fresh = deps({ HOME: home }, ['admin@books.test', 'admin@books.test']);
    expect(await runSecretsCommand(['set', 'admin_email', '--site', IDP], fresh.d)).toBe(0);
    expect(loadSecrets({ HOME: home }).get('admin_email')).toEqual({ value: 'admin@books.test', sites: [IDP] });
    // A value set again keeps the sites it was allowed.
    expect(await runSecretsCommand(['set', 'admin_password'], deps({ HOME: home }, ['another-password-1', 'another-password-1']).d)).toBe(0);
    expect(loadSecrets({ HOME: home }).get('admin_password')).toEqual({ value: 'another-password-1', sites: [IDP] });
  });

  it('a secret limited to its sites gets the new one added to them', async () => {
    const home = scratch();
    const file = join(home, '.config', 'hoike-runner', 'secrets.json');
    setSecret({ path: file, ownFolder: true }, 'admin_password', PASSWORD);
    writeFileSync(file, JSON.stringify({ admin_password: { value: PASSWORD, origins: [SITE] } }), { mode: 0o600 });
    expect(await runSecretsCommand(['set', 'admin_password', '--site', IDP], deps({ HOME: home }, []).d)).toBe(0);
    expect(loadSecrets({ HOME: home }).get('admin_password')).toEqual({ value: PASSWORD, origins: [SITE, IDP] });
  });

  it('refuses what is not a web origin, a value on the command line, and a pipe', async () => {
    const home = scratch();
    for (const args of [['set', 'admin_password', '--site', 'javascript:alert(1)'], ['set', 'admin_password', '--site'], ['set', 'admin_password', PASSWORD], ['set', 'admin_password', '--site', IDP, PASSWORD]]) {
      const r = deps({ HOME: home });
      expect(await runSecretsCommand(args, r.d), args.join(' ')).toBe(2);
      expect(r.out()).not.toContain(PASSWORD);
    }
    const piped = deps({ HOME: home });
    expect(await runSecretsCommand(['set', 'admin_password', '--site', IDP], { ...piped.d, interactive: false })).toBe(2);
  });

  it('list says each name’s sites', async () => {
    const home = scratch();
    const file = join(home, '.config', 'hoike-runner', 'secrets.json');
    setSecret({ path: file, ownFolder: true }, 'admin_email', 'admin@books.test');
    writeFileSync(file, JSON.stringify({ admin_email: 'admin@books.test', admin_password: { value: PASSWORD, sites: [IDP] }, pin_code: { value: '4711-9', origins: [SITE] } }), { mode: 0o600 });
    const r = deps({ HOME: home });
    expect(await runSecretsCommand(['list'], r.d)).toBe(0);
    expect(r.out()).toMatchInlineSnapshot(`
      "admin_email     (file)  on your app’s own sites
      admin_password  (file)  on your app’s own sites and https://login.books-idp.test
      pin_code        (file)  only on https://books.test"
    `);
  });
});

describe('secrets set --site asks the person at the terminal', () => {
  /** A terminal that types `answer` when it is asked. */
  function tty(answer: string) {
    const input = Object.assign(new PassThrough(), { isTTY: true, isRaw: false, setRawMode(on: boolean) { this.isRaw = on; return this; } }) as unknown as NodeJS.ReadStream;
    let shown = '';
    const output = { write: (text: string) => { shown += text; if (text.endsWith('[y/N] ')) queueMicrotask(() => { (input as unknown as PassThrough).write(answer); }); return true; } } as unknown as NodeJS.WriteStream;
    return { input, output, shown: () => shown };
  }
  const run = async (args: string[], answer: string, over: Partial<SecretsCommandDeps> = {}) => {
    const home = scratch();
    setSecret({ path: join(home, '.config', 'hoike-runner', 'secrets.json'), ownFolder: true }, 'admin_password', PASSWORD);
    const t = tty(answer);
    const said: string[] = [];
    const asked: string[] = [];
    const code = await runSecretsCommand(args, {
      env: { HOME: home }, say: (l) => { said.push(l); }, interactive: true, ask: async (p) => { asked.push(p); return PASSWORD; },
      confirm: (p) => askShown(p, t.input, t.output), ...over,
    });
    const file = JSON.parse(readFileSync(join(home, '.config', 'hoike-runner', 'secrets.json'), 'utf8')) as Record<string, unknown>;
    return { code, file, asked, shown: t.shown(), out: said.join('\n'), home };
  };

  it('y allows the site, and shows what was typed', async () => {
    const r = await run(['set', 'admin_password', '--site', IDP], 'y\r');
    expect(r.code).toBe(0);
    expect(r.shown).toBe(`Type the password for admin_password on ${IDP}? [y/N] y\n`);
    expect(r.file).toEqual({ admin_password: { value: PASSWORD, sites: [IDP] } });
  });

  it('N, nothing, anything else, or Ctrl+C saves nothing', async () => {
    for (const answer of ['N\r', '\r', 'yep\r', '\u0003']) {
      const r = await run(['set', 'admin_password', '--site', IDP], answer);
      expect(r.code, JSON.stringify(answer)).toBe(1);
      expect(r.out).toContain('Nothing was saved');
      expect(r.file).toEqual({ admin_password: PASSWORD });
    }
  });

  it('a new name is asked about before its value, and a refusal asks for none', async () => {
    const r = await run(['set', 'admin_email', '--site', IDP], 'n\r');
    expect([r.code, r.asked]).toEqual([1, []]);
    expect(r.shown).toContain(`Type the password for admin_email on ${IDP}? [y/N] `);
  });

  it('each new site is asked about; one refused saves none of them', async () => {
    const answers = ['y', 'n'];
    const prompts: string[] = [];
    const r = await run(['set', 'admin_password', '--site', IDP, '--site', EVIL], '', { confirm: async (p) => { prompts.push(p); return answers.shift(); } });
    expect(prompts).toEqual([`Type the password for admin_password on ${IDP}? [y/N] `, `Type the password for admin_password on ${EVIL}? [y/N] `]);
    expect([r.code, r.file]).toEqual([1, { admin_password: PASSWORD }]);
  });

  it('with no terminal it refuses and asks nothing', async () => {
    let asked = false;
    const r = await run(['set', 'admin_password', '--site', IDP], 'y\r', { interactive: false, confirm: async () => { asked = true; return 'y'; } });
    expect([r.code, asked, r.file]).toEqual([2, false, { admin_password: PASSWORD }]);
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
    const code = await runSecretsCommand(['set', 'admin_password'], { env: { HOIKE_SECRETS_FILE: file }, say: (l) => { said.push(l); }, interactive: true, ask: async () => PASSWORD, confirm: async () => 'y' });
    expect(code).toBe(78);
    expect(said.join('\n')).toBe(`The folder ${dir} can be changed by other users, so a secrets file there isn’t safe. Use a folder only you can change.`);
  });
});
