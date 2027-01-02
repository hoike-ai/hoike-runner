import { describe, expect, it } from 'vitest';
import { CONTRACT_VERSION, MAX_OWN_SITES, acceptEvent, acceptJob, isAccountProvider, readOnlyRules, secretsNamed, sitesTypedOn, type SignIn } from './index.js';

// What Hoʻike and a runner say to each other when a person signs in themselves: the job that opens the window, its answer, and the jobs that use the session after it.

const APP = 'http://localhost:3000';
const ADMIN_APP = 'http://localhost:4000';
type Raw = Record<string, any>;

const base = (change: (j: Raw) => void = () => undefined): Raw => {
  const j: Raw = {
    contract: CONTRACT_VERSION, jobId: 'own_1', leaseId: 'lease_1', kind: 'own_sign_in', capture: 'light', maxSeconds: 900, secrets: [],
    target: { product: { id: 'books' }, environment: { id: 'e', name: 'Local' }, baseUrl: `${APP}/`, baseUrls: { web: `${APP}/`, admin: `${ADMIN_APP}/` }, allowedOrigins: [APP, ADMIN_APP], refusedHosts: [] },
    signIn: { how: 'own_session', role: 'leader', origins: [] }, safety: { writes: 'none', rules: readOnlyRules([APP, ADMIN_APP]) }, browser: { device: 'Desktop' },
    work: { role: 'leader', roleName: 'Leader', startPath: '/plans' },
  };
  change(j);
  return j;
};
const answer = async (raw: Raw, keyType: 'customer' | 'hosted' = 'customer'): Promise<string> => {
  const r = await acceptJob(raw, { keyType, lookup: async () => [{ address: '93.184.216.34', family: 4 }] });
  return r.ok ? 'ok' : r.code;
};

describe('the job that opens the window', () => {
  it('is taken by a person’s own runner, with a first page on any of the environment’s apps', async () => {
    expect(await answer(base())).toBe('ok');
    expect(await answer(base((j) => { j.work.startPath = `${ADMIN_APP}/people`; }))).toBe('ok');
  });

  it('is refused with a first page elsewhere, with another way to sign in, for another role, or with writes', async () => {
    expect(await answer(base((j) => { j.work.startPath = 'https://evil.test/'; }))).not.toBe('ok');
    expect(await answer(base((j) => { j.work.startPath = '//evil.test/'; }))).not.toBe('ok');
    expect(await answer(base((j) => { j.signIn = { how: 'visitor', role: 'leader' }; }))).toBe('invalid');
    expect(await answer(base((j) => { j.signIn.role = 'admin'; }))).toBe('invalid');
    expect(await answer(base((j) => { j.safety.writes = 'scoped'; }))).toBe('writes_not_allowed');
  });

  it('never goes to Hoʻike’s own runner, nor does any job that uses such a session', async () => {
    const PUBLIC = 'https://books.test';
    const there = (j: Raw): void => { j.target = { ...j.target, baseUrl: `${PUBLIC}/`, baseUrls: { web: `${PUBLIC}/` }, allowedOrigins: [PUBLIC] }; j.safety.rules = readOnlyRules([PUBLIC]); };
    expect(await answer(base(there))).toBe('ok');
    expect(await answer(base(there), 'hosted')).toBe('invalid');
    const check = base((j) => { there(j); j.kind = 'sign_in_check'; j.work = { role: 'leader' }; });
    expect([await answer(check), await answer(check, 'hosted')]).toEqual(['ok', 'invalid']);
  });
});

describe('the answer', () => {
  const finished = (ownSignIn: unknown): Raw => ({
    contract: CONTRACT_VERSION, jobId: 'own_1', type: 'finished', at: 1, status: 'passed', summary: { steps: 0 }, ownSignIn,
    usage: { browserSeconds: 1, bytesCaptured: 0, bytesUploaded: 0, picturesTaken: 0, picturesKept: 0, bytesRecorded: 0 },
  });

  it('says how it went and which sites it went through, by origin only', () => {
    expect(acceptEvent(finished({ ok: true, followed: ['https://accounts.google.com'], sites: ['https://id.books.test'] }))).toMatchObject({ ok: true });
    expect(acceptEvent(finished({ ok: true, followed: ['https://idp.test/authorize?code=abc'], sites: [] }))).toMatchObject({ ok: false });
    expect(acceptEvent(finished({ ok: true, followed: Array.from({ length: MAX_OWN_SITES + 1 }, (_, i) => `https://s${String(i)}.test`), sites: [] }))).toMatchObject({ ok: false });
  });

  it('has no place for anything of the session, and one that didn’t take says why', () => {
    expect(acceptEvent(finished({ ok: true, followed: [], sites: [], state: { cookies: [] } }))).toMatchObject({ ok: false });
    expect(acceptEvent(finished({ ok: false, followed: [], sites: [] }))).toMatchObject({ ok: false });
    expect(acceptEvent(finished({ ok: false, reason: 'The window was closed.', followed: [], sites: [] }))).toMatchObject({ ok: true });
  });
});

describe('the sign-in kind own_session', () => {
  const own: SignIn = { how: 'own_session', role: 'leader', origins: ['https://id.books.test'] };

  it('names no secret and types nothing anywhere', () => {
    expect(secretsNamed(own)).toEqual([]);
    expect(sitesTypedOn(own, `${APP}/`)).toEqual([]);
  });

  it('knows other companies’ accounts by their host, not by a name that only looks like one', () => {
    expect(['accounts.google.com', 'login.microsoftonline.com', 'github.com', 'dev-1.okta.com'].map(isAccountProvider)).toEqual([true, true, true, true]);
    expect(['notgoogle.com', 'google.com.evil.test', 'id.books.test'].map(isAccountProvider)).toEqual([false, false, false]);
  });
});
