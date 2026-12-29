import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { CONTRACT_VERSION, acceptJob, readOnlyRules, type Job, type JobEvent, type StepEvent } from '../contract/index.js';
import { FixtureDriver, type FixtureSpec } from '../core/driver.js';
import type { EngineEvent } from '../core/types.js';
import type { JourneyStep } from '../control/types.js';
import { makeExecutor } from '../serve/execute.js';
import { HOSTED_STEP_SECRETS, cannotTypeStepSecrets, secretNamesOf } from './step-secrets.js';
import { type SecretStore } from './store.js';
import { storeFor } from './test-kit.js';

// A journey step may type a named secret, `{{secret.<name>}}`, on the customer's own runner: a lockout test types a wrong password six times, then the right one. The value
// comes from this runner's own secrets, is typed only on the app's own sites and the secret's allowed ones, and a run that needs a name this runner lacks stops before a browser
// opens, with the line that adds it. Hoʻike's own runner types no secret in a journey yet.

const PASSWORD = `pw-${randomBytes(8).toString('hex')}`;
const SITE = 'https://books.test';
const OTHER = 'https://other.test';

const spec: FixtureSpec = {
  start: 'blank',
  states: [
    { sig: 'blank', url: 'about:blank', elements: [] },
    { sig: 'login', url: `${SITE}/login`, elements: [{ ref: '@e1', role: 'textbox', name: 'Password' }, { ref: '@e2', role: 'button', name: 'Sign in' }] },
    { sig: 'locked', url: `${SITE}/login?locked`, elements: [{ ref: '@e1', role: 'textbox', name: 'Password' }], text: [{ text: 'Too many tries', region: [] }] },
  ],
  transitions: [{ fromSig: 'blank', eventKind: 'navigate', toSig: 'login' }, { fromSig: 'login', eventKind: 'click', targetRef: '@e2', toSig: 'locked' }],
  results: { 'attr @e1 type': 'password' },
};

const lockout: JourneyStep[] = [
  { event: { kind: 'navigate', payload: '/login' } },
  { event: { kind: 'fill', payload: 'wrong-password-1' }, targetName: 'Password' },
  { event: { kind: 'fill', payload: '{{secret.lockout_password}}' }, targetName: 'Password' },
];

const jobOf = (steps: JourneyStep[], secrets?: string[]): Job => ({
  contract: CONTRACT_VERSION, jobId: 'job1', leaseId: 'lease1', kind: 'journey', capture: 'light', maxSeconds: 60,
  target: { product: { id: 'p' }, environment: { id: 'e', name: 's' }, baseUrl: `${SITE}/`, baseUrls: { web: `${SITE}/` }, allowedOrigins: [SITE], refusedHosts: [] },
  signIn: { how: 'visitor', role: 'anonymous' }, safety: { writes: 'none', rules: readOnlyRules([SITE]) }, browser: { device: 'Desktop' },
  ...(secrets !== undefined ? { secrets } : {}),
  work: { journeyId: 'j', name: 'lockout', role: 'anonymous', window: {}, templates: { tag: 'hk000001' }, checks: [], steps },
} as unknown as Job);

async function run(job: Job, o: { secrets?: SecretStore; keyType?: 'customer' | 'hosted' } = {}) {
  const events: JobEvent[] = [];
  const typed: EngineEvent[] = [];
  let browsers = 0;
  const createDriver = (): FixtureDriver => {
    browsers++;
    const d = new FixtureDriver(spec);
    const real = d.dispatch.bind(d);
    d.dispatch = async (e) => { typed.push(e); await real(e); };
    return d;
  };
  const keyType = o.keyType ?? 'customer';
  const execute = makeExecutor({
    keyType, version: '1.0.0', env: keyType === 'hosted' ? { HOIKE_EGRESS_PROXY: 'http://127.0.0.1:9' } : {}, lookup: async () => [{ address: '93.184.216.34', family: 4 }], createDriver,
    ...(o.secrets !== undefined ? { secrets: o.secrets } : {}),
  });
  await execute(job, { emit: async (e) => { events.push(e); }, signal: new AbortController().signal, lost: false, exchange: async () => ({ state: 'lost', commands: [] }) });
  const finished = events.at(-1) as Extract<JobEvent, { type: 'finished' }>;
  return { finished, steps: events.filter((e): e is StepEvent => e.type === 'step'), typed, browsers, events };
}

describe('the names a journey needs', () => {
  it('are the whole-value secrets of its fill and type steps, once each, in order', () => {
    const steps: JourneyStep[] = [
      ...lockout, { event: { kind: 'type', payload: '{{secret.admin_email}}' }, targetName: 'Email' }, { event: { kind: 'fill', payload: '{{secret.lockout_password}}' }, targetName: 'Password' },
      { event: { kind: 'navigate', payload: '/x' } },
    ];
    expect(secretNamesOf(steps)).toEqual(['lockout_password', 'admin_email']);
    expect(secretNamesOf([{ event: { kind: 'navigate', payload: '/' } }])).toEqual([]);
  });

  it('travel in the job as names, and a job whose list leaves one out is refused', async () => {
    expect((await acceptJob(jobOf(lockout, ['lockout_password']), { keyType: 'customer' })).ok).toBe(true);
    const short = await acceptJob(jobOf(lockout, []), { keyType: 'customer' });
    expect(short.ok).toBe(false);
  });

  it('a job without the list may type none: one whose steps type a secret is refused before a browser opens, though the runner holds it', async () => {
    const { finished, browsers, typed } = await run(jobOf(lockout), { secrets: storeFor([SITE], { lockout_password: PASSWORD }) });
    expect(browsers).toBe(0);
    expect(typed).toEqual([]);
    expect(finished).toMatchObject({ status: 'error', summary: { error: 'invalid' } });
    expect((finished.summary as { reason: string }).reason).toContain('leaves it out');
  });

  it('a name the job does not list is missing, in the same words as one the runner does not hold', () => {
    const held = cannotTypeStepSecrets(['lockout_password'], 'customer', storeFor([SITE], { lockout_password: PASSWORD }), [], [SITE]);
    const notHeld = cannotTypeStepSecrets(['lockout_password'], 'customer', storeFor([SITE], { admin_password: PASSWORD }), [], [SITE]);
    expect(held).toBeDefined();
    expect(held).toBe(notHeld);
    expect(cannotTypeStepSecrets(['lockout_password'], 'customer', storeFor([SITE], { lockout_password: PASSWORD }), ['lockout_password'], [SITE])).toBeUndefined();
  });
});

describe('a secret saved for other products', () => {
  it('is, for this product’s job, one that is not saved: the same code and words, before any browser opens', async () => {
    const job = jobOf(lockout, ['lockout_password']);
    const other = await run(job, { secrets: storeFor([SITE], { lockout_password: { value: PASSWORD, products: ['ledger'] } }) });
    const none = await run(job, { secrets: storeFor([SITE], { admin_password: PASSWORD }) });
    expect(other.browsers).toBe(0);
    expect(none.browsers).toBe(0);
    expect(other.finished.summary).toEqual(none.finished.summary);
    expect(other.finished).toMatchObject({ status: 'error', summary: { error: 'missing_secrets' } });
    expect(other.typed).toEqual([]);
  });

  it('is typed by a job for a product it is saved for, and so is one saved before products were kept', async () => {
    for (const secret of [{ value: PASSWORD, products: ['ledger', 'p'] }, PASSWORD]) {
      const { finished, typed } = await run(jobOf(lockout, ['lockout_password']), { secrets: storeFor([SITE], { lockout_password: secret }) });
      expect(finished.status, JSON.stringify(finished)).toBe('passed');
      expect(typed.some((e) => e.payload === PASSWORD)).toBe(true);
    }
  });
});

describe('a secret saved for one environment', () => {
  const OF_STAGING = `st-${randomBytes(8).toString('hex')}`;
  const typedBy = async (held: Parameters<typeof storeFor>[1]): Promise<string[]> =>
    (await run(jobOf(lockout, ['lockout_password']), { secrets: storeFor([SITE], held) })).typed.filter((e) => e.kind === 'fill').map((e) => String(e.payload)).slice(1);

  it('is typed before the one that is for any environment, by that environment’s job alone', async () => {
    expect(await typedBy({ lockout_password: PASSWORD, 'lockout_password@e': OF_STAGING })).toEqual([OF_STAGING]);
    expect(await typedBy({ lockout_password: PASSWORD, 'lockout_password@other': OF_STAGING })).toEqual([PASSWORD]);
  });

  it('is, for another environment’s job, one that is not saved', async () => {
    const other = await run(jobOf(lockout, ['lockout_password']), { secrets: storeFor([SITE], { 'lockout_password@other': OF_STAGING }) });
    expect(other).toMatchObject({ browsers: 0, finished: { status: 'error', summary: { error: 'missing_secrets' } } });
  });

  it('falls to the one for any environment when it is for another product', async () => {
    expect(await typedBy({ lockout_password: PASSWORD, 'lockout_password@e': { value: OF_STAGING, products: ['ledger'] } })).toEqual([PASSWORD]);
  });
});

describe('a secret in a journey step, on the customer\'s runner', () => {
  it('is typed on the app\'s own site, beside a literal wrong password; nothing else holds the value', async () => {
    const { finished, typed, steps, events } = await run(jobOf(lockout, ['lockout_password']), { secrets: storeFor([SITE], { lockout_password: PASSWORD }) });
    expect(finished.status, JSON.stringify(finished)).toBe('passed');
    expect(typed.filter((e) => e.kind === 'fill').map((e) => e.payload)).toEqual(['wrong-password-1', PASSWORD]);
    expect(steps[2]!.event?.payload).toBe('{{secret.lockout_password}}');
    expect(JSON.stringify(events)).not.toContain(PASSWORD);
  });

  it('confirmed for none of the job’s sites stops the run before a browser opens, with the command that shows them and asks', async () => {
    const { finished, typed, browsers } = await run(jobOf(lockout, ['lockout_password']), { secrets: storeFor([SITE], { lockout_password: { value: PASSWORD, origins: [OTHER] } }) });
    expect(finished.status).toBe('error');
    expect(typed).toEqual([]);
    expect(browsers).toBe(0);
    expect(JSON.stringify(finished.summary)).toContain(`may not type lockout_password on ${SITE}`);
    expect(JSON.stringify(finished.summary)).toContain('hoike-runner secrets confirm lockout_password');
  });

  it('missing from this runner stops the run before a browser opens, with the line that adds it', async () => {
    const twoNames = [...lockout, { event: { kind: 'fill' as const, payload: '{{secret.admin_password}}' }, targetName: 'Password' }];
    for (const secrets of [undefined, storeFor([SITE], { admin_password: 'x-y-z-1' })]) {
      const { finished, browsers } = await run(jobOf(twoNames, ['lockout_password', 'admin_password']), secrets !== undefined ? { secrets } : {});
      expect(browsers).toBe(0);
      expect(finished).toMatchObject({ status: 'error', summary: { error: 'missing_secrets' } });
      const reason = (finished.summary as { reason: string }).reason;
      expect(reason).toContain('hoike-runner secrets set lockout_password');
      expect(reason.includes('hoike-runner secrets set admin_password')).toBe(secrets === undefined);
    }
  });
});

describe('Hoʻike\'s own runner', () => {
  it('refuses a journey that types a secret, before a browser opens, and points to the person\'s own runner', async () => {
    const { finished, browsers } = await run(jobOf(lockout, ['lockout_password']), { keyType: 'hosted' });
    expect(browsers).toBe(0);
    expect(finished).toMatchObject({ status: 'error', summary: { error: 'invalid' } });
    const reason = (finished.summary as { reason: string }).reason;
    expect(reason).toContain('that is coming');
    expect(reason).toContain('Your own runner can run this journey now');
    // Its own words, should a job come that its door let through.
    expect(cannotTypeStepSecrets(['lockout_password'], 'hosted', storeFor([SITE], { lockout_password: PASSWORD }), ['lockout_password'], [SITE])).toBe(HOSTED_STEP_SECRETS);
  });
});
