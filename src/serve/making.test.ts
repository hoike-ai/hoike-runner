import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { BOT_CHECK_STOPPED, CONTRACT_VERSION, readOnlyRules, type FinishedEvent, type Job, type JobEvent } from '../contract/index.js';
import { FixtureDriver } from '../core/driver.js';
import { liveSecrets } from '../secrets/live.js';
import { botCheckOn } from '../session/bot-check-stop.js';
import { makeExecutor } from './execute.js';

// A sign-up on an identity provider's own pages, where a bot check is common. The browser is a stand-in. Whole makings, with real Chrome: `making.integration.test.ts`.

const SITE = 'https://books.test';
const IDP = 'https://id.books.test';
let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'hoike-idp-')); writeFileSync(join(dir, 'secrets.json'), '{}', { mode: 0o600 }); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

/** `letsThrough`: a click on Create account gets on. `making`: absent, an ordinary journey does the same. */
async function signUp({ letsThrough, making }: { letsThrough: boolean; making: boolean }): Promise<{ finished: FinishedEvent; looks: number }> {
  let looks = 0;
  const env = { HOME: dir, HOIKE_SECRETS_FILE: join(dir, 'secrets.json') };
  const createDriver = (): FixtureDriver => {
    const fields = [{ ref: '@e1', role: 'textbox', name: 'Email' }, { ref: '@e2', role: 'textbox', name: 'Password' }, { ref: '@e3', role: 'button', name: 'Create account' }];
    const d = new FixtureDriver({
      start: 'home',
      states: [{ sig: 'home', url: `${SITE}/`, elements: [] }, { sig: 'idp', url: `${IDP}/sign-up`, elements: fields }, { sig: 'done', url: `${SITE}/welcome`, elements: [{ ref: '@e1', role: 'heading', name: 'Welcome' }] }],
      transitions: [{ fromSig: 'home', eventKind: 'navigate', toSig: 'idp' }, ...(letsThrough ? [{ fromSig: 'idp', eventKind: 'click' as const, targetRef: '@e3', toSig: 'done' }] : [])],
    });
    d.hideTyping = async (e) => (e.target?.ref === '@e2' ? 'password' : 'plain');
    Object.assign(d, { detectBotCheck: async () => { looks++; return { found: true, signal: 'a widget' }; } });
    return d;
  };
  const fill = (payload: string, targetName: string) => ({ event: { kind: 'fill', payload }, targetName });
  const job = {
    contract: CONTRACT_VERSION, jobId: 'j', leaseId: 'l', kind: 'journey', capture: 'light', maxSeconds: 60, secrets: making ? ['admin_email', 'admin_password'] : [],
    ...(making ? { making: { id: 'acc_1', stage: 'sign_up', role: 'admin', email: { secret: 'admin_email', address: 'a1@inbox.test' }, password: { secret: 'admin_password' } } } : {}),
    target: { product: { id: 'books' }, environment: { id: 'env_1', name: 'Staging' }, baseUrl: `${SITE}/`, baseUrls: { web: `${SITE}/` }, allowedOrigins: [SITE, IDP], refusedHosts: [], accepted: { sites: [SITE, IDP], production: [] } },
    signIn: { how: 'visitor', role: 'anonymous' }, safety: { writes: 'open', rules: { ...readOnlyRules([SITE]), identityOrigins: [IDP] } }, browser: { device: 'Desktop' },
    work: { journeyId: 'j', name: 'j', role: 'anonymous', window: {}, templates: { tag: 'hk000001' }, checks: [], steps: [
      { event: { kind: 'navigate', payload: `${IDP}/sign-up` } }, ...(making ? [fill('{{secret.admin_email}}', 'Email'), fill('{{secret.admin_password}}', 'Password')] : []),
      { event: { kind: 'click' }, targetName: 'Create account', checks: [{ kind: 'url', contains: '/welcome' }] },
    ] },
  } as unknown as Job;
  const events: JobEvent[] = [];
  await makeExecutor({ keyType: 'customer', version: '1.0.0', env, secrets: liveSecrets(env, () => undefined), lookup: async () => [{ address: '93.184.216.34', family: 4 }], createDriver })(
    job, { emit: async (e) => { events.push(e); }, signal: new AbortController().signal, lost: false, exchange: async () => ({ state: 'lost', commands: [] }) });
  return { finished: events.at(-1) as FinishedEvent, looks };
}

describe('a page with a bot check while a test account is made', () => {
  it('stops nothing as long as the steps get on: it isn’t even looked for', async () => {
    const { finished, looks } = await signUp({ letsThrough: true, making: true });
    expect([finished.status, looks], JSON.stringify(finished)).toEqual(['passed', 0]);
    expect(readFileSync(join(dir, 'secrets.json'), 'utf8')).toContain('admin_password@env_1~acc_1');
  });

  it('is named, with what to do, once a step can’t get on', async () => {
    const { finished, looks } = await signUp({ letsThrough: false, making: true });
    expect(finished).toMatchObject({ status: 'failed', summary: { error: BOT_CHECK_STOPPED, reason: expect.stringContaining('The sign-up could not go on, and the page shows a bot check. Turn off the bot check for sign-up on Staging, or use its test keys. If it had let the browser through, the step that failed says what else is wrong.') } });
    expect(looks).toBe(1);
  });

  it('is named while the role is given too: at the sign-in, and on a page of the journey itself', async () => {
    const browser = { detectBotCheck: async () => ({ found: true, signal: 'a widget' }) };
    const job = { making: { stage: 'give_role' }, target: { environment: { name: 'Staging' } } } as unknown as Job;
    expect(await botCheckOn(browser, job, 'sign_in')).toContain('The sign-in could not go on, and the page shows a bot check. Turn off the bot check for sign-in on Staging');
    expect(await botCheckOn(browser, job, 'steps')).toContain('The journey that gives the role could not go on, and the page shows a bot check. Turn off the bot check on that page on Staging');
  });

  it('stops any other journey there before it touches the page, as ever', async () => {
    expect((await signUp({ letsThrough: true, making: false })).finished.status).toBe('failed');
  });
});
