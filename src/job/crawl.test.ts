import { describe, expect, it, vi } from 'vitest';
import type { JobEvent } from '../contract/index.js';
import { FixtureDriver, type FixtureSpec } from '../core/driver.js';
import { withOriginGuard } from '../screens/origin-guard.js';
import { runCrawlJob, type CrawlJob, type CrawlJobDeps } from './crawl.js';

// What a crawl on somebody else's computer needs beyond one in Hoʻike's own process: a cancel that arrives while it works, and a time limit that counts the browser's opening.

const SITE = 'http://localhost:3000';
const pages = ['home', 'a', 'b', 'c'];
const SPEC: FixtureSpec = {
  start: 'home',
  states: pages.map((sig, i) => ({ sig, url: `${SITE}/${i === 0 ? '' : sig}`, elements: pages.slice(i + 1, i + 2).map((name) => ({ ref: 'e1', role: 'link', name })) })),
  transitions: pages.slice(0, -1).map((fromSig, i) => ({ fromSig, eventKind: 'click' as const, targetRef: 'e1', toSig: pages[i + 1]! })),
};
const JOB: CrawlJob = { jobId: 'jr_1', capture: 'full', target: { product: { id: 'p' }, allowedOrigins: [SITE] }, maxSeconds: 900, work: { role: 'anonymous', startUrls: [`${SITE}/`], maxStates: 40, stopWhenFull: true } };

async function run(over: Partial<CrawlJobDeps> = {}, onStep: (n: number) => void = () => undefined, job = JOB) {
  const events: JobEvent[] = [];
  const driver = new FixtureDriver(SPEC);
  const finished = await runCrawlJob(job, {
    driver, runner: { version: '1.0.0', where: 'customer' }, emit: async (e) => { events.push(e); if (e.type === 'step') onStep(e.step); }, ...over,
  });
  return { finished, steps: events.filter((e) => e.type === 'step').length, types: events.map((e) => e.type) };
}

describe('a crawl job', () => {
  it('finds every page when nothing stops it', async () => {
    expect(await run()).toMatchObject({ finished: { status: 'passed', summary: { steps: 4 } }, steps: 4 });
  });

  it('that is canceled opens no further page, ends as canceled, and still tells of the page it had found', async () => {
    const abort = new AbortController();
    // Page 0 is told of once its link was clicked: page 1 is found after that, and is waiting for its own click when the cancel comes.
    const driver = new FixtureDriver(SPEC);
    const open = driver.open.bind(driver);
    const opened: string[] = [];
    driver.open = async (url) => { opened.push(url); if (opened.length === 4) abort.abort(); return open(url); };
    const r = await run({ signal: abort.signal, driver });
    expect(r.steps).toBe(2);
    expect(r.finished).toMatchObject({ status: 'error', summary: { cancelled: true, steps: 2 } });
    expect(opened).toHaveLength(4);
  });

  it('that was canceled before it began opens no page', async () => {
    const abort = new AbortController();
    abort.abort();
    const r = await run({ signal: abort.signal });
    expect([r.types, r.finished.summary.cancelled]).toEqual([['started', 'finished'], true]);
  });

  it('that the app sends to an address off the environment fails with the host and the way out, and no more of the address', async () => {
    const away = 'http://auth.localhost:8090/realms/a/auth?client_id=web&state=s3cr3t&redirect_uri=http%3A%2F%2Flocalhost%3A3000%2Fback';
    // The start page answers with a redirect: the browser opens it, and is then somewhere else.
    const inner = new FixtureDriver({ start: 'home', states: [{ sig: 'home', url: away, elements: [] }], transitions: [] });
    const open = vi.spyOn(inner, 'open').mockResolvedValue(undefined);
    const { finished } = await run({ driver: withOriginGuard(inner, [SITE], SITE) });
    expect(finished).toMatchObject({ status: 'error', summary: { error: 'start_failed' } });
    expect(finished.summary.reason).toBe('It was sent to auth.localhost:8090, which isn’t part of this environment. Add it under Sign-in and other addresses to let Hoʻike follow it.');
    expect(open.mock.calls).toEqual([[`${SITE}/`]]);
  });

  it('that runs out of time keeps what it found, and the time began when the job did', async () => {
    const r = await run({ beganAt: Date.now() - 901_000 });
    expect(r.finished).toMatchObject({ status: 'passed', summary: { steps: 1, ended: 'time_limit' } });
    expect(r.steps).toBe(1);
  });
});
