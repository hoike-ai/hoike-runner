import { expect, it } from 'vitest';
import { CONTRACT_VERSION, acceptJob, type Job, type JobEvent } from '../contract/index.js';
import { readOnlyRules } from '../contract/safety.js';
import { FixtureDriver, type FixtureSpec } from '../core/driver.js';
import { makeExecutor } from './execute.js';

// V1: two things the hosted path needs and does not have. Both fail on purpose until the product code changes

const SITE = 'https://books.test';
const job = {
  contract: CONTRACT_VERSION, jobId: 'jr_1', leaseId: 'lease_1', kind: 'journey', capture: 'full', maxSeconds: 60,
  target: { product: { id: 'books' }, environment: { id: 'books-staging', name: 'staging', kind: 'tested' }, baseUrl: SITE, baseUrls: { web: SITE }, allowedOrigins: [SITE], productionHosts: [] },
  signIn: { how: 'visitor', role: 'anonymous' }, safety: { writes: 'none', rules: readOnlyRules([SITE]) }, browser: { device: 'Desktop' },
  work: { journeyId: 'j1', versionId: 'jv_1', name: 'Look', role: 'anonymous', window: {}, templates: { fixture: {}, tag: 'hk000001' }, checks: [], pictures: [], steps: [{ event: { kind: 'navigate', payload: '/a' } }] },
} as unknown as Job;
const spec: FixtureSpec = { start: 'a', states: [{ sig: 'a', url: `${SITE}/a`, elements: [{ ref: 'e1', role: 'heading', name: 'A' }] }], transitions: [] };

it('takes a job when its own network has no public DNS: only the egress proxy can resolve names there', async () => {
  // What Docker's resolver answers on the internal `runner` network.
  const noDns = async (host: string): Promise<never> => { throw Object.assign(new Error(`getaddrinfo EAI_AGAIN ${host}`), { code: 'EAI_AGAIN' }); };
  expect(await acceptJob(job, { keyType: 'hosted', lookup: noDns, deferWithoutDns: true })).toMatchObject({ ok: true });
  // Only the runner itself defers: Hoʻike's side (no option) keeps the full check, and a name it cannot resolve is refused.
  expect(await acceptJob(job, { keyType: 'hosted', lookup: noDns })).toMatchObject({ ok: false, code: 'env_not_public' });
});

it('takes pictures: a full run on a runner reports at least one', async () => {
  const events: JobEvent[] = [];
  const run = { emit: async (e: JobEvent) => { events.push(e); }, signal: new AbortController().signal, lost: false } as never;
  await makeExecutor({ keyType: 'hosted', version: '1.0.0', env: { HOIKE_EGRESS_PROXY: 'http://egress:3128' }, lookup: async () => [{ address: '93.184.216.34', family: 4 }], createDriver: () => new FixtureDriver(spec) })(job, run);
  const finished = events.find((e) => e.type === 'finished');
  expect(finished).toMatchObject({ status: 'passed' });
  expect(finished).toMatchObject({ usage: { picturesTaken: 1 } });
});

it('runs the standard screen checks of a full run: an error page fails here as it does in Hoʻike\'s own process', async () => {
  const errorPage: FixtureSpec = { start: 'a', states: [{ sig: 'a', url: `${SITE}/a`, elements: [{ ref: 'e1', role: 'heading', name: 'Something went wrong' }] }], transitions: [] };
  const events: JobEvent[] = [];
  const run = { emit: async (e: JobEvent) => { events.push(e); }, signal: new AbortController().signal, lost: false } as never;
  await makeExecutor({ keyType: 'hosted', version: '1.0.0', env: { HOIKE_EGRESS_PROXY: 'http://egress:3128' }, lookup: async () => [{ address: '93.184.216.34', family: 4 }], createDriver: () => new FixtureDriver(errorPage) })(job, run);
  expect(events.find((e) => e.type === 'finished')).toMatchObject({ status: 'failed' });
});

it('the hosted runner opens nothing for a journey when it has no egress proxy', async () => {
  const events: JobEvent[] = [];
  const run = { emit: async (e: JobEvent) => { events.push(e); }, signal: new AbortController().signal, lost: false } as never;
  let opened = 0;
  await makeExecutor({ keyType: 'hosted', version: '1.0.0', env: {}, lookup: async () => [{ address: '93.184.216.34', family: 4 }], createDriver: () => { opened++; return new FixtureDriver(spec); } })(job, run);
  expect(events.find((e) => e.type === 'finished')).toMatchObject({ status: 'error', summary: { error: 'runner_error' } });
  expect(opened).toBe(0);
});
