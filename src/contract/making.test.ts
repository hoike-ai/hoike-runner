import { describe, expect, it } from 'vitest';
import { inboxWantIn, journeyStepSchema } from '../control/step-schema.js';
import { CONTRACT_VERSION, acceptJob, accountResponseSchema, inboxRequestSchema, inboxResponseSchema, readOnlyRules, signInSchema } from './index.js';

// The three jobs that make a test account, and the question for its mail.

const SITE = 'https://books.test';
type Raw = Record<string, any>;
const making = (stage: string): Raw => ({ id: 'acc_1', stage, role: 'admin', email: { secret: 'admin_email', address: 'a1@inbox.test' }, password: { secret: 'admin_password' } });
const fill = (name: string, targetName: string): Raw => ({ event: { kind: 'fill', payload: `{{secret.${name}}}` }, targetName });
const base = (stage: string): Raw => ({
  contract: CONTRACT_VERSION, jobId: 'j', leaseId: 'l', capture: 'light', maxSeconds: 60, secrets: ['admin_email', 'admin_password', 'owner_password'], making: making(stage),
  target: { product: { id: 'books' }, environment: { id: 'e', name: 'Staging' }, baseUrl: `${SITE}/`, baseUrls: { web: `${SITE}/` }, allowedOrigins: [SITE], refusedHosts: [], accepted: { sites: [SITE], production: [] } },
  safety: { writes: 'open', rules: readOnlyRules([SITE]) }, browser: { device: 'Desktop' },
});
const recipe = (role: string, names: string[]): Raw => ({ how: 'recipe', role, origins: [], doneWhen: [{ kind: 'text', contains: 'Hi' }], steps: [{ event: { kind: 'navigate', payload: '/sign-in' } }, ...names.map((n) => fill(n, n))] });
const work = (role: string, steps: Raw[]): Raw => ({ journeyId: 'j', name: 'j', role, window: {}, templates: { tag: 'hk000001' }, checks: [], steps });
const STAGES: Record<string, () => Raw> = {
  sign_up: () => ({ ...base('sign_up'), kind: 'journey', signIn: { how: 'visitor', role: 'anonymous' }, work: work('anonymous', [fill('admin_email', 'Email'), fill('admin_password', 'Password'), { event: { kind: 'fill', payload: '{{inbox.code}}' }, targetName: 'Code' }]) }),
  give_role: () => ({ ...base('give_role'), kind: 'journey', signIn: recipe('owner', ['owner_password']), work: work('owner', [fill('admin_email', 'Search')]) }),
  check: () => ({ ...base('check'), kind: 'sign_in_check', safety: { writes: 'none', rules: readOnlyRules([SITE]) }, signIn: recipe('admin', ['admin_email', 'admin_password']), work: { role: 'admin' } }),
};
const answer = async (stage: string, change: (j: Raw) => void = () => undefined, keyType: 'customer' | 'hosted' = 'customer'): Promise<string> => {
  const j = STAGES[stage]!();
  change(j);
  const r = await acceptJob(j, { keyType, settings: { sites: [{ origin: SITE, marking: 'test' }], allowOpenWrites: true, refusedHosts: [] }, lookup: async () => [{ address: '93.184.216.34', family: 4 }] });
  return r.ok ? 'ok' : `${r.code}: ${r.message}`;
};

describe('the jobs that make a test account', () => {
  it('are taken by a customer’s own runner, and never by Hoʻike’s', async () => {
    for (const stage of Object.keys(STAGES)) {
      expect(await answer(stage), stage).toBe('ok');
      expect(await answer(stage, undefined, 'hosted'), stage).not.toBe('ok');
    }
  });

  it('are refused where the site isn’t accepted, as on every Production environment', async () => {
    for (const stage of Object.keys(STAGES)) {
      expect(await answer(stage, (j) => { delete j.target.accepted; }), stage).toMatch(/only on the accepted sites of a Local or Test environment/);
      expect(await answer(stage, (j) => { j.target.accepted.sites = ['https://other.test']; }), stage).toMatch(/https:\/\/books\.test is not/);
    }
  });

  it('are what their stage says', async () => {
    expect(await answer('sign_up', (j) => { j.work.steps.splice(1, 1); })).toMatch(/never types admin_password/);
    expect(await answer('sign_up', (j) => { j.signIn = recipe('anonymous', ['owner_password']); })).toMatch(/nobody is signed in/);
    expect(await answer('give_role', (j) => { j.signIn.role = 'admin'; j.work.role = 'admin'; })).toMatch(/can't give itself its role/);
    expect(await answer('check', (j) => { j.signIn = recipe('admin', ['admin_email', 'owner_password']); })).toMatch(/nothing else/);
    expect(await answer('check', (j) => { j.making.stage = 'sign_up'; })).toMatch(/is not a sign in check/);
  });
});

describe('what a mail holds', () => {
  const step = (kind: string, payload: string) => journeyStepSchema.safeParse({ event: { kind, payload }, ...(kind === 'navigate' ? {} : { targetName: 'Code' }) });
  it('is the whole payload of the step that uses it', () => {
    for (const [k, p] of [['fill', '{{inbox.code}}'], ['type', '{{inbox.code}}'], ['navigate', '{{inbox.link}}'], ['navigate', '{{inbox.link:/verify}}']] as const) expect(step(k, p).success, p).toBe(true);
    for (const [k, p] of [['fill', 'x{{inbox.code}}'], ['fill', '{{inbox.link}}'], ['navigate', '{{inbox.code}}'], ['navigate', '/?c={{inbox.code}}'], ['navigate', '{{inbox.link:verify}}'], ['press', '{{inbox.code}}'], ['fill', '{{inbox.text}}']] as const) expect(step(k, p).success, p).toBe(false);
    expect(inboxWantIn({ kind: 'navigate', payload: '{{inbox.link:/verify}}' })).toEqual({ want: 'link', path: '/verify' });
  });

  it('a sign-in may ask for a code, and opens no link', () => {
    const with_ = (event: Raw): boolean => signInSchema.safeParse({ ...recipe('admin', ['admin_email']), steps: [...recipe('admin', ['admin_email']).steps, event] }).success;
    expect(with_({ event: { kind: 'fill', payload: '{{inbox.code}}' }, targetName: 'Code' })).toBe(true);
    expect(with_({ event: { kind: 'navigate', payload: '{{inbox.link}}' } })).toBe(false);
  });

  it('is asked for by the lease alone: a question that names an address, a workspace or an account isn’t one', () => {
    const q = { contract: CONTRACT_VERSION, jobId: 'j', leaseId: 'l', ask: 'a1', want: 'code', waitMs: 25_000 };
    expect(inboxRequestSchema.safeParse(q).success).toBe(true);
    for (const more of [{ address: 'b1@inbox.test' }, { to: 'b1@inbox.test' }, { workspace: 'w' }, { making: 'acc_2' }, { path: '/x' }, { waitMs: 25_001 }]) expect(inboxRequestSchema.safeParse({ ...q, ...more }).success, JSON.stringify(more)).toBe(false);
    expect(inboxResponseSchema.safeParse({ state: 'found', value: '123456' }).success).toBe(true);
    for (const bad of [{ state: 'found', value: '123' }, { state: 'found', value: '12 34' }, { state: 'waiting', mails: 2 }]) expect(inboxResponseSchema.safeParse(bad).success).toBe(false);
  });

  it('the account answer lists accounts by id, and says only which are unwanted', () => {
    const parse = (testAccounts: unknown): boolean => accountResponseSchema.safeParse({ testAccounts }).success;
    expect(parse([{ id: 'acc_1', role: 'admin', environment: 'e' }, { id: 'acc_2', role: 'admin', environment: 'e', unwanted: true }])).toBe(true);
    expect(parse([{ id: 'acc_1', role: 'admin', environment: 'e', unwanted: false }])).toBe(false);
  });
});
