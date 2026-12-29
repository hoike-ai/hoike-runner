import { describe, expect, it } from 'vitest';
import { CONTRACT_VERSION, claimResponseSchema, secretsTypedBy, type Job, type JobEvent } from '../contract/index.js';
import { readOnlyRules } from '../contract/safety.js';
import { FixtureDriver, type FixtureSpec, type ReviewCommand, type ReviewCommandResult } from '../core/driver.js';
import { type SecretStore } from '../secrets/store.js';
import { storeFor } from '../secrets/test-kit.js';
import { makeExecutor } from '../serve/execute.js';
import { acceptJob } from '../contract/accept.js';
import { withNamedSecrets } from '../secrets/named-secrets.js';

// Hoʻike's own runner signs in with the values that came with its lease, for that one job, and writes nothing but the sign-in's own request.

const SITE = 'https://books.test';
const PASSWORD = 'correct-horse/9 &c';
const EMAIL = 'tester@books.test';
const GIVEN = storeFor([SITE], { username: EMAIL, password: PASSWORD });

const spec: FixtureSpec = {
  start: 'home',
  states: [
    { sig: 'blank', url: 'about:blank', elements: [] },
    { sig: 'signin', url: `${SITE}/sign-in`, elements: [{ ref: '@e1', role: 'textbox', name: 'Email' }, { ref: '@e2', role: 'textbox', name: 'Password' }, { ref: '@e3', role: 'button', name: 'Sign in' }, { ref: '@e4', role: 'button', name: 'Accept cookies' }] },
    { sig: 'home', url: `${SITE}/`, elements: [{ ref: '@e1', role: 'heading', name: `Hello ${EMAIL}` }, { ref: '@e5', role: 'button', name: 'Delete everything' }], text: [{ text: `Your password is ${PASSWORD}`, region: [] }] },
  ],
  transitions: [{ fromSig: 'blank', eventKind: 'navigate', toSig: 'signin' }, { fromSig: 'signin', eventKind: 'click', targetRef: '@e3', toSig: 'home' }],
  results: { 'attr @e2 type': 'password' },
};
const fill = (name: string, targetName: string) => ({ event: { kind: 'fill', payload: `{{secret.${name}}}` }, targetName });
const click = (targetName: string) => ({ event: { kind: 'click' }, targetName });
const open = { event: { kind: 'navigate', payload: '/sign-in' } };
const PLAIN = [open, fill('username', 'Email'), fill('password', 'Password'), click('Sign in')];

const jobWith = (steps: unknown[]): Job => ({
  contract: CONTRACT_VERSION, jobId: 'job_1', leaseId: 'lease_1', kind: 'journey', capture: 'light', maxSeconds: 60,
  target: { product: { id: 'books' }, environment: { id: 'e', name: 'staging' }, baseUrl: `${SITE}/`, baseUrls: { web: `${SITE}/` }, allowedOrigins: [SITE], refusedHosts: [] },
  signIn: { how: 'recipe', role: 'member', origins: [], doneWhen: [{ kind: 'text', contains: 'Hello' }], steps },
  secrets: secretsTypedBy({ how: 'recipe', role: 'member', origins: [], doneWhen: [{ kind: 'text', contains: 'Hello' }], steps } as never),
  safety: { writes: 'none', rules: readOnlyRules([SITE]) }, browser: { device: 'Desktop' },
  work: { journeyId: 'j', name: 'Look', role: 'member', window: {}, templates: { tag: 'hk000001' }, checks: [], steps: [{ id: 's1', event: { kind: 'navigate', payload: '/' } }] },
} as unknown as Job);

/** A browser that notes, in order, what was done and when the page was let write (`+`) or held to reads again (`-`). */
class Noting extends FixtureDriver {
  readonly did: string[] = [];
  writing = false;
  override async dispatch(e: Parameters<FixtureDriver['dispatch']>[0]): Promise<void> {
    if (e.kind !== 'navigate') this.did.push(`${e.kind}${this.writing ? '+' : '-'}`);
    if (e.kind === 'navigate') this.writing = false; // a new document has its guard
    await super.dispatch(e);
  }
  override async open(url: string): Promise<void> { this.writing = false; await super.open(url); }
  async reviewBatch(commands: readonly ReviewCommand[]): Promise<ReviewCommandResult[]> {
    for (const c of commands) if (c.kind === 'eval' && c.script.includes('signIn')) this.writing = !c.script.includes('signIn("")');
    return commands.map(() => ({ ok: true, value: this.writing })); // the guard answers whether the document may write
  }
}

async function run(job: Job, secrets: SecretStore | undefined, over: { keyType?: 'hosted' | 'customer'; own?: SecretStore } = {}) {
  const browsers: Noting[] = [];
  const events: JobEvent[] = [];
  await makeExecutor({
    keyType: over.keyType ?? 'hosted', version: '1', env: { HOIKE_EGRESS_PROXY: 'http://egress:4750' }, lookup: async () => [{ address: '93.184.216.34', family: 4 }],
    createDriver: () => { const d = new Noting(spec); browsers.push(d); return d; }, ...(over.own !== undefined ? { secrets: over.own } : {}),
  })(job, { signal: new AbortController().signal, lost: false, emit: async (e: JobEvent) => { events.push(e); }, ...(secrets !== undefined ? { secrets } : {}) } as never);
  return { browsers, events, end: events.at(-1) as Extract<JobEvent, { type: 'finished' }> };
}

/** Runs the plain recipe on the hosted runner with this browser and answers the last event. */
async function endOf(make: () => Noting): Promise<JobEvent | undefined> {
  const events: JobEvent[] = [];
  await makeExecutor({
    keyType: 'hosted', version: '1', env: { HOIKE_EGRESS_PROXY: 'http://egress:4750' }, lookup: async () => [{ address: '93.184.216.34', family: 4 }], createDriver: make,
  })(jobWith(PLAIN), { signal: new AbortController().signal, lost: false, emit: async (e: JobEvent) => { events.push(e); }, secrets: GIVEN } as never);
  return events.at(-1);
}

describe('the hosted runner signs in', () => {
  it('with what came with its lease, and no event holds a value', async () => {
    const { end, events } = await run(jobWith(PLAIN), GIVEN);
    expect(end.status).toBe('passed');
    const all = JSON.stringify(events);
    for (const v of [PASSWORD, encodeURIComponent(PASSWORD), EMAIL]) expect(all).not.toContain(v);
    expect(all).toContain('[redacted]');
  });

  it('not without them, and says which is missing without telling a person to change the runner', async () => {
    const none = await run(jobWith(PLAIN), undefined);
    expect(none.end).toMatchObject({ status: 'error', summary: { error: 'cannot_sign_in' } });
    const some = await run(jobWith(PLAIN), storeFor([SITE], { username: EMAIL }));
    expect(some.end.summary.reason).toMatch(/password/);
    expect(some.end.summary.reason).not.toMatch(/HOIKE_SECRET/);
    expect([...none.browsers, ...some.browsers]).toEqual([]);
  });

  it('never with secrets of the computer it runs on; and a customer\'s runner never with any that Hoʻike sends', async () => {
    expect((await run(jobWith(PLAIN), undefined, { own: GIVEN })).end.summary.error).toBe('cannot_sign_in');
    expect((await run(jobWith(PLAIN), GIVEN, { keyType: 'customer' })).end.summary.error).toBe('cannot_sign_in');
  });

  it('not in a live session, whatever it was handed', async () => {
    const session = { ...jobWith(PLAIN), kind: 'session', work: { role: 'member', idleSeconds: 60 } } as unknown as Job;
    const { end, browsers } = await run(session, GIVEN);
    expect([end.status, browsers]).toEqual(['error', []]);
  });

  it('one job\'s values are not there for the next', async () => {
    const execute = makeExecutor({ keyType: 'hosted', version: '1', env: { HOIKE_EGRESS_PROXY: 'http://egress:4750' }, lookup: async () => [{ address: '93.184.216.34', family: 4 }], createDriver: () => new Noting(spec) });
    const ends: JobEvent[] = [];
    const base = { signal: new AbortController().signal, lost: false, emit: async (e: JobEvent) => { if (e.type === 'finished') ends.push(e); } };
    await execute(jobWith(PLAIN), { ...base, secrets: GIVEN } as never);
    await execute(jobWith(PLAIN), base as never);
    expect(ends.map((e) => (e as { status: string }).status)).toEqual(['passed', 'error']);
  });
});

describe('it writes nothing but the sign-in\'s own request', () => {
  const signInPart = async (steps: unknown[], keyType: 'hosted' | 'customer' = 'hosted') => {
    const r = await run(jobWith(steps), keyType === 'hosted' ? GIVEN : undefined, { keyType, ...(keyType === 'customer' ? { own: GIVEN } : {}) });
    return { ...r, did: r.browsers[0]!.did };
  };

  it('only the click that sends what was typed may write', async () => {
    expect((await signInPart(PLAIN)).did).toEqual(['fill-', 'fill-', 'click+']);
    expect((await signInPart([open, click('Accept cookies'), ...PLAIN.slice(1)])).did).toEqual(['click-', 'fill-', 'fill-', 'click+']);
  });

  it('a step after it may not, though it is in the recipe', async () => {
    const r = await signInPart([...PLAIN, click('Delete everything')]);
    expect(r.did).toEqual(['fill-', 'fill-', 'click+', 'click-']);
    expect(r.browsers[0]!.writing).toBe(false);
  });

  it('a sign-in in two parts may send each', async () => {
    expect((await signInPart([open, fill('username', 'Email'), click('Accept cookies'), fill('password', 'Password'), click('Sign in')])).did).toEqual(['fill-', 'click+', 'fill-', 'click+']);
  });

  it('a click between two typings of the same secret writes nothing the second time', async () => {
    const r = await signInPart([open, fill('password', 'Password'), click('Accept cookies'), fill('password', 'Password'), click('Sign in')]);
    expect(r.did).toEqual(['fill-', 'click+', 'fill-', 'click-']);
  });

  it('each secret typed earns one write', async () => {
    const three = storeFor([SITE], { username: EMAIL, password: PASSWORD, code: '123456' });
    const r = await run(jobWith([open, fill('username', 'Email'), click('Accept cookies'), fill('password', 'Password'), click('Accept cookies'), fill('code', 'Password'), click('Sign in')]), three);
    expect(r.browsers[0]!.did).toEqual(['fill-', 'click+', 'fill-', 'click+', 'fill-', 'click+']);
  });

  it('a hold that failed ends the sign-in', async () => {
    class Stuck extends Noting {
      override async reviewBatch(commands: readonly ReviewCommand[]): Promise<ReviewCommandResult[]> {
        if (commands.some((c) => c.kind === 'eval' && c.script.includes('signIn("")'))) throw new Error('the page is gone');
        return super.reviewBatch(commands);
      }
    }
    expect(await endOf(() => new Stuck(spec))).toMatchObject({ type: 'finished', status: 'error' });
  });

  // The real batch does not throw when the page's script fails; it answers `{ ok: false }`.
  it('a hold the page\'s script failed ends the sign-in', async () => {
    class Failed extends Noting {
      override async reviewBatch(commands: readonly ReviewCommand[]): Promise<ReviewCommandResult[]> {
        if (commands.some((c) => c.kind === 'eval' && c.script.includes('signIn("")'))) return commands.map(() => ({ ok: false, error: 'the script failed' }));
        return super.reviewBatch(commands);
      }
    }
    const d = new Failed(spec);
    expect(await endOf(() => d)).toMatchObject({ type: 'finished', status: 'error' });
    expect(d.did).not.toContain('click-'); // nothing after the held click ran as a sign-in
  });

  it('a hold that answers anything but false ends the sign-in', async () => {
    for (const value of [true, 'no guard', undefined]) {
      class Odd extends Noting {
        override async reviewBatch(commands: readonly ReviewCommand[]): Promise<ReviewCommandResult[]> {
          if (commands.some((c) => c.kind === 'eval' && c.script.includes('signIn("")'))) return commands.map(() => ({ ok: true, value }));
          return super.reviewBatch(commands);
        }
      }
      expect(await endOf(() => new Odd(spec))).toMatchObject({ type: 'finished', status: 'error' });
    }
  });

  it('a browser that cannot run page programs ends the sign-in on the hosted runner', async () => {
    class Mute extends Noting {}
    (Mute.prototype as { reviewBatch?: unknown }).reviewBatch = undefined;
    expect(await endOf(() => new Mute(spec))).toMatchObject({ type: 'finished', status: 'error' });
  });

  it('a customer\'s own runner is held to the same limit', async () => {
    expect((await signInPart([...PLAIN, click('Delete everything')], 'customer')).did).toEqual(['fill-', 'fill-', 'click+', 'click-']);
  });
});

describe('a hosted job\'s own steps never name a secret', () => {
  const withStep = (keyType: 'hosted' | 'customer') => {
    const job = jobWith(PLAIN);
    (job as { work: { steps: unknown[] } }).work.steps = [{ id: 's1', event: { kind: 'fill', payload: '{{secret.password}}' }, targetName: 'Search' }];
    return acceptJob(job, { keyType, lookup: async () => [{ address: '93.184.216.34', family: 4 }] });
  };
  it('is refused on the hosted side, and still fine on a customer\'s runner', async () => {
    const hosted = await withStep('hosted');
    expect(hosted.ok).toBe(false);
    expect(hosted.ok === false && hosted.message).toMatch(/secret/i);
    expect((await withStep('customer')).ok).toBe(true);
  });
  it('and the browser stops typing values once the sign-in is done', async () => {
    const { end, browsers } = await run(jobWith(PLAIN), GIVEN);
    expect(end.status).toBe('passed');
    const typed: string[] = [];
    const wall = withNamedSecrets(browsers[0]!, { secrets: GIVEN, allowedOrigins: () => [SITE], typing: () => false });
    await expect(wall.dispatch({ kind: 'fill', payload: '{{secret.password}}', targetName: 'Search' } as never)).rejects.toThrow(/sign-in is over/);
    expect(typed).toEqual([]);
  });
});

describe('the claim answer', () => {
  const answer = (secrets?: unknown) => ({ status: 'job', job: jobWith(PLAIN), heartbeatSeconds: 15, leaseExpiresAt: 1, ...(secrets !== undefined ? { secrets } : {}) });
  it('may carry values beside the job, and the job itself has no field for one', () => {
    expect(claimResponseSchema.safeParse(answer()).success).toBe(true);
    expect(claimResponseSchema.safeParse(answer({ password: { value: PASSWORD, origins: [SITE] } })).success).toBe(true);
    // A value without the sites it is confirmed for is no answer at all.
    for (const bare of [PASSWORD, { value: PASSWORD }, { value: PASSWORD, origins: [] }]) expect(claimResponseSchema.safeParse(answer({ password: bare })).success).toBe(false);
    expect(claimResponseSchema.safeParse(answer({ 'Not a name': { value: PASSWORD, origins: [SITE] } })).success).toBe(false);
    expect(claimResponseSchema.safeParse({ ...answer(), job: { ...jobWith(PLAIN), secrets: { password: PASSWORD } } }).success).toBe(false);
  });
});
