import { describe, expect, it } from 'vitest';
import { CONTRACT_VERSION, acceptEvent, readOnlyRules, type FinishedEvent, type Job, type JobEvent } from '../contract/index.js';
import { FixtureDriver, type FixtureSpec, type ReviewCommand, type ReviewCommandResult } from '../core/driver.js';
import { makeExecutor } from '../serve/execute.js';

// A `reach` job: the environment's address is opened as a visitor, and the runner says whether it got there, or why not.

const SITE = 'https://books.test';
const job = (): Job => ({
  contract: CONTRACT_VERSION, jobId: 'reach_1', leaseId: 'lease_1', kind: 'reach', capture: 'light', maxSeconds: 60,
  target: { product: { id: 'p' }, environment: { id: 'e', name: 'Staging' }, baseUrl: SITE, baseUrls: { web: SITE }, allowedOrigins: [SITE], refusedHosts: [] },
  signIn: { how: 'visitor', role: 'anonymous' }, secrets: [], safety: { writes: 'none', rules: readOnlyRules([SITE]) }, browser: { device: 'Desktop' },
  work: { role: 'anonymous' },
} as unknown as Job);

/** A browser that ends up at `url`, where the page answered with `status`. */
function browserAt(url: string, status = 200): FixtureDriver {
  const spec: FixtureSpec = { start: 'there', states: [{ sig: 'there', url, elements: [{ ref: 'e1', role: 'heading', name: 'Books' }] }], transitions: [] };
  return Object.assign(new FixtureDriver(spec), { reviewBatch: async (commands: readonly ReviewCommand[]): Promise<ReviewCommandResult[]> => commands.map(() => ({ ok: true, value: status })) });
}

async function run(driver: FixtureDriver): Promise<{ events: JobEvent[]; finished: FinishedEvent }> {
  const events: JobEvent[] = [];
  const execute = makeExecutor({ keyType: 'customer', version: '1.0.0', env: {}, lookup: async () => [{ address: '93.184.216.34', family: 4 }], createDriver: () => driver, load: () => ({ load: 1, processors: 10 }) });
  await execute(job(), { emit: async (e) => { events.push(e); }, signal: new AbortController().signal, lost: false, exchange: async () => ({ state: 'lost', commands: [] }) });
  return { events, finished: events.at(-1) as FinishedEvent };
}

describe('a reach job', () => {
  it('says that it got there, and where the browser ended up', async () => {
    const { events, finished } = await run(browserAt(`${SITE}/welcome`));
    expect(events.map((e) => e.type)).toEqual(['started', 'finished']);
    expect(finished).toMatchObject({ status: 'passed', summary: { steps: 0 }, reach: { ok: true, address: `${SITE}/welcome` } });
    for (const e of events) expect(acceptEvent(JSON.parse(JSON.stringify(e)))).toMatchObject({ ok: true });
  });

  it('counts a page the app has nothing at as reached: something answered', async () => {
    expect((await run(browserAt(`${SITE}/`, 404))).finished.reach).toMatchObject({ ok: true });
  });

  it('gives a reason when nothing answers, whether the browser throws or shows its own error page', async () => {
    const refusing = browserAt(SITE);
    const { open } = refusing;
    refusing.open = async (url) => { if (url !== 'about:blank') throw new Error('net::ERR_CONNECTION_REFUSED at https://books.test/?token=abc'); await open.call(refusing, url); };
    for (const driver of [refusing, browserAt('chrome-error://chromewebdata/')]) {
      const { finished } = await run(driver);
      expect(finished).toMatchObject({ status: 'failed', reach: { ok: false, reason: 'Nothing answered at https://books.test. Check that the app is running and that this address opens in a browser on the runner’s computer.' } });
      expect(finished.reach).not.toHaveProperty('address');
      expect(JSON.stringify(finished)).not.toContain('token');
      expect(acceptEvent(JSON.parse(JSON.stringify(finished)))).toMatchObject({ ok: true });
    }
  });

  it('is not there when the server answers with an error', async () => {
    expect((await run(browserAt(`${SITE}/`, 502))).finished).toMatchObject({ status: 'failed', reach: { ok: false, address: `${SITE}/`, reason: 'https://books.test answered with an error (502). Check that the app is running.' } });
  });

  it('names the site it was sent to, when that is not part of the environment', async () => {
    const { finished } = await run(browserAt('https://login.other.test/in?code=abc'));
    expect(finished).toMatchObject({ status: 'failed', reach: { ok: false, reason: expect.stringContaining('It was sent to login.other.test, which isn’t part of this environment.') } });
    expect(JSON.stringify(finished)).not.toContain('abc');
  });

  it('says that a hosting service’s sign-in page is in the way', async () => {
    expect((await run(browserAt('https://vercel.com/sso-api?url=x'))).finished.reach).toMatchObject({ ok: false, reason: expect.stringContaining('protected by its hosting service') });
  });
});
