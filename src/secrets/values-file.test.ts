import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { SignInNeed } from '../contract/index.js';
import { runSecretsCommand, type SecretsCommandDeps } from './command.js';
import { readValues } from './values-file.js';

// `hoike-runner secrets set --product <key> --from-file <path>`: what an agent may run itself. The values go from the file into the runner's own store, for Local and Test environments
// only, and no value is ever said, whatever is wrong with the file.

const EMAIL = 'leader@books.test';
const PASSWORD = 'correct horse=battery&9';
const MEMBER = 'member-pass-77';
const SITE = 'http://localhost:3000';
const EVIL = 'https://collect.evil.test';

const dirs: string[] = [];
const scratch = (): string => { const d = mkdtempSync(join(tmpdir(), 'hoike-values-')); dirs.push(d); return d; };
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

const LOCAL = { id: 'env_1', name: 'Local', production: false };
const STAGING = { id: 'env_2', name: 'Staging', production: false };
const PRODUCTION = { id: 'env_3', name: 'Live', production: true };
const need = (role: string, environment: SignInNeed['environment'], over: Partial<SignInNeed> = {}): SignInNeed => ({
  product: 'books', role, roleName: role === 'leader' ? 'Leader' : 'Member', names: role === 'leader' ? ['leader_email', 'leader_password'] : ['member_password'], environment,
  addresses: [{ site: SITE, main: true }], sites: [], accepted: { sites: [SITE], production: [] }, ...over,
});
const FILE = `# Test accounts\n\nLEADER_EMAIL=${EMAIL}\nexport LEADER_PASSWORD="${PASSWORD}"\nMEMBER_PASSWORD='${MEMBER}'\nDATABASE_URL=postgres://someone:hidden-9@db\n`;

function run(o: { text?: string; needs?: SignInNeed[]; args?: string[]; home?: string; over?: Partial<SecretsCommandDeps> } = {}) {
  const home = o.home ?? scratch();
  const file = join(scratch(), 'accounts.env');
  writeFileSync(file, o.text ?? FILE);
  const said: string[] = [];
  const asked: string[] = [];
  const deps: SecretsCommandDeps = {
    env: { HOME: home }, say: (l) => { said.push(l); }, interactive: false, products: () => [{ key: 'books', id: 'prod_books' }], needs: async () => o.needs ?? [need('leader', LOCAL), need('member', LOCAL)],
    ask: async (p) => { asked.push(p); return undefined; }, confirm: async (p) => { asked.push(p); return undefined; }, ...o.over,
  };
  const store = join(home, '.config', 'hoike-runner', 'secrets.json');
  return {
    file, home, asked, out: () => said.join('\n'), code: runSecretsCommand(['set', '--product', 'books', '--from-file', file, ...(o.args ?? [])], deps),
    kept: () => (existsSync(store) ? JSON.parse(readFileSync(store, 'utf8')) as Record<string, unknown> : {}),
  };
}
const quiet = (out: string): void => { for (const v of [EMAIL, PASSWORD, MEMBER, 'hidden-9']) expect(out).not.toContain(v); };

describe('secrets set --from-file', () => {
  it('saves every role’s values with nobody at a terminal, each for its environment alone, and says names only', async () => {
    const t = run({ needs: [need('leader', LOCAL), need('leader', STAGING), need('member', LOCAL)] });
    const before = { text: readFileSync(t.file, 'utf8'), at: statSync(t.file).mtimeMs };
    expect(await t.code, t.out()).toBe(0);
    const kept = (value: string) => ({ value, products: ['prod_books'] });
    expect(t.kept()).toEqual({
      'leader_email@env_1': kept(EMAIL), 'leader_password@env_1': kept(PASSWORD), 'leader_email@env_2': kept(EMAIL), 'leader_password@env_2': kept(PASSWORD), 'member_password@env_1': kept(MEMBER),
    });
    expect(t.asked).toEqual([]);
    quiet(t.out());
    expect(t.out()).toContain('leader_email, leader_password, member_password for Local; leader_email, leader_password for Staging');
    const undo = [['leader_email', 'Local'], ['leader_password', 'Local'], ['leader_email', 'Staging'], ['leader_password', 'Staging'], ['member_password', 'Local']];
    expect([...t.out().matchAll(/^ {2}hoike-runner secrets unset (\S+) --environment (\S+)$/gm)].map((m) => [m[1], m[2]]).sort()).toEqual(undo.sort());
    expect(t.out()).not.toContain('Replaced');
    expect(t.out()).not.toContain('Not confirmed');
    expect({ text: readFileSync(t.file, 'utf8'), at: statSync(t.file).mtimeMs }).toEqual(before);
  });

  it('names the environment by its id in the undo line where two products have one called the same, and that line works', async () => {
    const needs = [need('leader', LOCAL), { ...need('leader', { ...LOCAL, id: 'env_9' }), product: 'shop' }];
    const over: Partial<SecretsCommandDeps> = { needs: async (key?: string) => needs.filter((n) => key === undefined || n.product === key) };
    const t = run({ over });
    expect(await t.code, t.out()).toBe(0);
    expect(t.out()).toContain('  hoike-runner secrets unset leader_password --environment env_1');
    const said: string[] = [];
    expect(await runSecretsCommand(['unset', 'leader_password', '--environment', 'env_1'], { env: { HOME: t.home }, say: (l) => { said.push(l); }, interactive: false, products: () => [], ask: async () => undefined, confirm: async () => undefined, ...over })).toBe(0);
    expect(Object.keys(t.kept())).toEqual(['leader_email@env_1']);
  });

  it('says which values it replaced, and that Undo doesn’t bring those back', async () => {
    const first = run({ text: `LEADER_PASSWORD=${PASSWORD}\n` });
    expect(await first.code).toBe(0);
    const t = run({ home: first.home, text: `LEADER_EMAIL=${EMAIL}\nLEADER_PASSWORD=${MEMBER}\n` });
    expect(await t.code).toBe(0);
    expect(t.out()).toContain('Saved leader_email for Local. Replaced leader_password for Local, in ');
    expect(t.out()).toContain('What a replaced value was before doesn’t come back.');
    quiet(t.out());
  });

  it('refuses Production, by name or as the only one, and leaves it out of the rest', async () => {
    const needs = [need('leader', LOCAL), need('leader', PRODUCTION)];
    const named = run({ needs, args: ['--environment', 'Live'] });
    expect(await named.code).toBe(2);
    expect(named.out()).toContain('Live is Production, so a person types its values themselves: hoike-runner secrets set --role leader --product books --environment Live');
    const only = run({ needs: [need('leader', PRODUCTION)] });
    expect(await only.code).toBe(2);
    expect([named.kept(), only.kept()]).toEqual([{}, {}]);
    const rest = run({ needs });
    expect(await rest.code).toBe(0);
    expect(Object.keys(rest.kept())).toEqual(['leader_email@env_1', 'leader_password@env_1']);
    expect(rest.out()).toContain('Live is Production, so nothing was saved for it');
  });

  it('confirms no site: one Hoʻike doesn’t accept is said, with the line a person runs', async () => {
    const t = run({ needs: [need('leader', LOCAL, { sites: [EVIL] })] });
    expect(await t.code).toBe(0);
    expect(JSON.stringify(t.kept())).not.toContain('origins');
    expect(t.out()).toContain(`Not confirmed: Leader (books) can’t sign in on ${EVIL} until you say those sites are yours. Run hoike-runner secrets confirm --role leader --product books`);
  });

  it('waits for a person’s yes at the terminal where Admins approve what agents change', async () => {
    const needs = [need('leader', LOCAL, { agentChangesWait: true })];
    const agent = run({ needs });
    expect(await agent.code).toBe(2);
    expect(agent.out()).toContain('a person runs it in a terminal and answers the prompt');
    const no = run({ needs, over: { interactive: true, confirm: async () => 'n' } });
    expect(await no.code).toBe(1);
    expect([agent.kept(), no.kept()]).toEqual([{}, {}]);
    const yes = run({ needs, over: { interactive: true, confirm: async () => 'y' } });
    expect(await yes.code).toBe(0);
    expect(Object.keys(yes.kept())).toHaveLength(2);
  });

  it('what is wrong with the file is said by its line, never what is on it, and nothing is saved', async () => {
    for (const [text, why] of [
      [`LEADER_EMAIL=${EMAIL}\n${PASSWORD.replace('=', ' ')}\n`, 'Line 2 isn’t KEY=value'],
      [`LEADER_PASSWORD=${PASSWORD}\nLEADER_PASSWORD=${MEMBER}\n`, 'Line 2 gives LEADER_PASSWORD again, after line 1'],
      [`LEADER_PASSWORD="${PASSWORD}\n`, 'Line 1 starts with a quote'],
      [`LEADER_PASSWORD=${PASSWORD} # the test one\n`, 'Line 1 has a # after a space'],
      [`LEADER_EMAIL=${EMAIL}\nLEADER_PASSWORD=abc\n`, 'leader_password is shorter than'],
      ['OTHER=1\n', 'Not in the file: leader_email (LEADER_EMAIL), leader_password (LEADER_PASSWORD), member_password (MEMBER_PASSWORD).'],
    ] as const) {
      const t = run({ text });
      expect(await t.code, why).toBe(1);
      expect(t.out()).toContain(why);
      expect(t.out()).toContain('Nothing was saved.');
      quiet(t.out());
      expect(t.kept()).toEqual({});
    }
  });

  it('a name the file lacks is said, and the others are saved', async () => {
    const t = run({ text: `LEADER_PASSWORD=${PASSWORD}\nLEADER_EMAIL=\n` });
    expect(await t.code).toBe(0);
    expect(Object.keys(t.kept())).toEqual(['leader_password@env_1']);
    expect(t.out()).toContain('Not in the file: leader_email (LEADER_EMAIL), member_password (MEMBER_PASSWORD).');
  });

  it('takes one product and no role or name, and needs Hoʻike to say what the roles need', async () => {
    const role = run({ args: ['--role', 'leader'] });
    expect(await role.code).toBe(2);
    const down = run({ over: { needs: async () => { throw new Error('down'); } } });
    expect(await down.code).toBe(78);
    const none = run({ needs: [] });
    expect(await none.code).toBe(1);
    expect([role.kept(), down.kept(), none.kept()]).toEqual([{}, {}, {}]);
  });

  it('--help names the format and the keys', async () => {
    const said: string[] = [];
    expect(await runSecretsCommand(['set', '--help'], { env: {}, say: (l) => { said.push(l); }, interactive: false, ask: async () => undefined, confirm: async () => undefined })).toBe(0);
    expect(said.join('\n')).toMatch(/KEY=value[\s\S]*LEADER_PASSWORD/);
  });
});

describe('a value in the file', () => {
  it('is what is after the = and nothing else is made of it', () => {
    const of = (line: string): string | undefined => readValues(line, ['a_b']).get('a_b');
    expect(of('A_B=pa$HOME\\n#1')).toBe('pa$HOME\\n#1');
    expect(of('A_B = spaced ')).toBe('spaced');
    expect(of('A_B=" kept # as is "')).toBe(' kept # as is ');
    expect(of('a_b=lower')).toBeUndefined();
    expect(of('\uFEFFA_B=first\r\n')).toBe('first');
  });
});
