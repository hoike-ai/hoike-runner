import { describe, expect, it } from 'vitest';
import { CONTRACT_VERSION, readOnlyRules, type Job, type JobEvent, type StepEvent } from '../contract/index.js';
import { FixtureDriver } from '../core/driver.js';
import type { EngineEvent } from '../core/types.js';
import { secretStoreOf } from '../secrets/store.js';
import { makeExecutor } from './execute.js';

// An app at one address whose sign-in page is at another. When the job lists the sign-in page's origin where the browser may go and under its write rules, a step there is
// performed as on the app, and a secret the owner allowed on that site (`hoike-runner secrets set <name> --site <origin>`) is typed there. A job without it goes nowhere near.

const APP = 'http://app.localhost:8090';
const AUTH = 'http://auth.localhost:8090';
const PASSWORD = 'correct-horse-battery';

const STEPS = [{ event: { kind: 'navigate', payload: `${AUTH}/sign-in` } }, { event: { kind: 'fill', payload: '{{secret.app_password}}' }, targetName: 'Password' }];

const jobOf = (origins: string[], steps = STEPS): Job => ({
  contract: CONTRACT_VERSION, jobId: 'job1', leaseId: 'lease1', kind: 'journey', capture: 'light', maxSeconds: 60,
  target: { product: { id: 'p' }, environment: { id: 'e', name: 'staging', kind: 'tested' }, baseUrl: `${APP}/`, baseUrls: { web: `${APP}/` }, allowedOrigins: origins, productionHosts: [] },
  signIn: { how: 'visitor', role: 'anonymous' }, secrets: ['app_password'], safety: { writes: 'none', rules: readOnlyRules(origins) }, browser: { device: 'Desktop' },
  work: {
    journeyId: 'j', name: 'sign in', role: 'anonymous', window: {}, templates: { fixture: {}, tag: 'hk000001' }, pictures: [], checks: [],
    steps,
  },
} as unknown as Job);

async function run(origins: string[], steps = STEPS) {
  const sent: EngineEvent[] = [];
  const execute = makeExecutor({
    keyType: 'customer', version: '1.0.0', env: {}, lookup: async () => [{ address: '127.0.0.1', family: 4 }],
    secrets: secretStoreOf({ app_password: { value: PASSWORD, sites: [AUTH] } }),
    createDriver: () => {
      const d = new FixtureDriver({
        start: 'home',
        states: [
          { sig: 'home', url: `${APP}/`, elements: [{ ref: 'e1', role: 'heading', name: 'App' }] },
          { sig: 'sign-in', url: `${AUTH}/sign-in`, elements: [{ ref: 'e1', role: 'textbox', name: 'Password' }] },
        ],
        transitions: [{ fromSig: 'home', eventKind: 'navigate', toSig: 'sign-in' }],
        results: { 'attr @e1 type': 'password' },
      });
      const real = d.dispatch.bind(d);
      d.dispatch = async (e) => { sent.push(e); await real(e); };
      return d;
    },
  });
  const events: JobEvent[] = [];
  await execute(jobOf(origins, steps), { emit: async (e) => { events.push(e); }, signal: new AbortController().signal, lost: false, exchange: async () => ({ state: 'lost', commands: [] }) });
  return {
    finished: events.at(-1) as Extract<JobEvent, { type: 'finished' }>,
    steps: events.filter((e): e is StepEvent => e.type === 'step'),
    typed: sent.some((e) => e.payload === PASSWORD),
  };
}

describe('a sign-in page on another address of the environment', () => {
  it('is acted on, and the secret allowed there is typed', async () => {
    const { finished, steps, typed } = await run([APP, AUTH]);
    expect(finished.status).toBe('passed');
    expect(steps.map((s) => s.status)).toEqual(['pass', 'pass']);
    expect(typed).toBe(true);
  });

  it('is outside a job that does not list it: the step is not performed and nothing is typed', async () => {
    // The navigation alone: a step after it would wait for a field that never comes.
    const { finished, steps, typed } = await run([APP], STEPS.slice(0, 1));
    expect(finished.status).not.toBe('passed');
    expect(JSON.stringify(steps[0])).toContain('outside this environment');
    expect(typed).toBe(false);
  });
});
