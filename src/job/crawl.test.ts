import { describe, expect, it } from 'vitest';
import type { JobEvent } from '../contract/index.js';
import { FixtureDriver, type FixtureSpec } from '../core/driver.js';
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

  it('that is canceled tries no further link, and ends as canceled with no map', async () => {
    const abort = new AbortController();
    const r = await run({ signal: abort.signal }, (n) => { if (n === 1) abort.abort(); });
    expect(r.steps).toBe(2);
    expect(r.finished).toMatchObject({ status: 'error', summary: { cancelled: true, steps: 2 } });
    expect(r.finished.graph).toBeUndefined();
  });

  it('that was canceled before it began opens no page', async () => {
    const abort = new AbortController();
    abort.abort();
    const r = await run({ signal: abort.signal });
    expect([r.types, r.finished.summary.cancelled]).toEqual([['started', 'finished'], true]);
  });

  it('that runs out of time keeps what it found, and the time began when the job did', async () => {
    const r = await run({ beganAt: Date.now() - 901_000 });
    expect(r.finished).toMatchObject({ status: 'passed', summary: { steps: 1 } });
    expect(r.finished.graph?.nodes).toHaveLength(1);
  });
});
