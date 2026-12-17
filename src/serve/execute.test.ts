import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { describe, expect, it } from 'vitest';
import { CONTRACT_VERSION, acceptEvent, readOnlyRules, type Job, type JobEvent, type RunnerSettings, type StepEvent } from '../contract/index.js';
import { FixtureDriver, type FixtureSpec } from '../core/driver.js';
import { makeExecutor } from './execute.js';
import type { JobRun } from './serve.js';

// What the executor does with the checks and pictures a job asks for. The same over HTTP, against rows: Hoʻike's `src/runners/remote-journey.pg.test.ts`.

const SITE = 'https://books.test';
/** The fake browser goes where its transitions say, so the step's path picks them. */
const specOf = (path: string): FixtureSpec => ({
  start: 'home',
  states: [
    { sig: 'home', url: `${SITE}/`, elements: [{ ref: 'e1', role: 'heading', name: 'Books' }] },
    { sig: 'a', url: `${SITE}/a`, elements: [{ ref: 'e1', role: 'heading', name: 'A' }] },
    { sig: 'bad', url: `${SITE}/bad`, elements: [{ ref: 'e1', role: 'alert', name: 'Something went wrong' }] },
  ],
  transitions: [{ fromSig: 'home', eventKind: 'navigate', toSig: path === '/bad' ? 'bad' : 'a' }],
});
const jobOf = (path: string, over: { capture?: 'light' | 'full'; tests?: unknown[] } = {}): Job => ({
  contract: CONTRACT_VERSION, jobId: 'job1', leaseId: 'lease1', kind: 'journey', capture: over.capture ?? 'full', maxSeconds: 60,
  target: { product: { id: 'p' }, environment: { id: 'e', name: 's', kind: 'tested' }, baseUrl: SITE, baseUrls: { web: SITE }, allowedOrigins: [SITE], productionHosts: [] },
  signIn: { how: 'visitor', role: 'anonymous' }, safety: { writes: 'none', rules: readOnlyRules([SITE]) }, browser: { device: 'Desktop' },
  work: {
    journeyId: 'j', name: 'j', role: 'anonymous', window: {}, templates: { fixture: {}, tag: 'hk000001' }, pictures: [], steps: [{ event: { kind: 'navigate', payload: path } }],
    checks: over.tests !== undefined ? [{ route: path, role: 'anonymous', tests: over.tests }] : [],
  },
} as unknown as Job);

async function run(path: string, o: Parameters<typeof jobOf>[1] = {}, over: Partial<JobRun> = {}) {
  const events: JobEvent[] = [];
  const execute = makeExecutor({ keyType: 'customer', version: '1.0.0', env: {}, lookup: async () => [{ address: '93.184.216.34', family: 4 }], createDriver: () => new FixtureDriver(specOf(path)) });
  await execute(jobOf(path, o), { emit: async (e) => { events.push(e); }, signal: new AbortController().signal, lost: false, exchange: async () => ({ state: 'lost', commands: [] }), ...over });
  const finished = events.at(-1) as Extract<JobEvent, { type: 'finished' }>;
  return { finished, steps: events.filter((e): e is StepEvent => e.type === 'step') };
}

describe('a job\'s checks', () => {
  it('run: a page that shows an error fails its step', async () => {
    const { finished, steps } = await run('/bad');
    expect(finished).toMatchObject({ status: 'failed', summary: { failedSteps: [0] } });
    expect(steps[0]!.screenChecks.find((c) => c.checkId === 'ui/no-error-surface')?.status).toBe('fail');
    expect((await run('/a')).finished.status).toBe('passed');
  });

  it('one this runner cannot do ends the job in error, never passed', async () => {
    const sig = (await run('/a')).steps[0]!.after!.sig;
    const test = (data: object) => ({ id: 't1', surface: { route: '/a', role: 'anonymous' }, pre: { ui: { value: sig }, data }, event: { kind: 'scroll' }, outcome: { invariants: [] }, lifecycle: 'active' });
    expect((await run('/a', { tests: [test({})] })).finished.status).toBe('passed');
    // It reads the product's data, which no runner has. An empty table would have let this one pass.
    const { finished, steps } = await run('/a', { tests: [test({ rows: { books: { exactly: 0 } } })] });
    expect(finished).toMatchObject({ status: 'error', summary: { error: 'checks_not_done', reason: expect.stringContaining('step 1') } });
    expect(steps[0]!.screenChecks.find((c) => c.testId === 't1')).toMatchObject({ status: 'skipped', reason: expect.stringContaining('data') });
  });
});

describe('a job\'s pictures', () => {
  it('go where the run sends them, and the step names the one it got', async () => {
    const { finished, steps } = await run('/a', { capture: 'light' }, { keepPicture: async () => 'shot_1' });
    expect(steps[0]!.picture).toMatchObject({ kept: 'uploaded', pictureId: 'shot_1' });
    expect(finished.usage).toMatchObject({ picturesTaken: 1, picturesKept: 1 });
  });

  it('that can be sent nowhere are said to be missing, and why', async () => {
    expect((await run('/a')).steps[0]!.picture).toEqual({ kept: 'none', reason: expect.stringContaining('can’t send pictures') });
    const refused = await run('/a', {}, { keepPicture: async () => { throw new Error('storage said no'); } });
    expect([refused.finished.status, refused.steps[0]!.picture]).toEqual(['passed', { kept: 'none', reason: 'storage said no' }]);
  });
});

describe('a journey that changes the site', () => {
  const allowed: RunnerSettings = { sites: [{ origin: SITE, marking: 'test', unattendedWrites: true }], allowOpenWrites: false, productionHosts: [] };
  const open = (jobId: string): Job => { const j = jobOf('/a'); return { ...j, jobId, safety: { ...j.safety, writes: 'open' } } as Job; };
  const executor = (settings: RunnerSettings | undefined, opened: string[], gate: Promise<void> = Promise.resolve()) => {
    let n = 0;
    return makeExecutor({
      keyType: 'customer', version: '1.0.0', env: {}, lookup: async () => [{ address: '93.184.216.34', family: 4 }], ...(settings !== undefined ? { settings } : {}),
      createDriver: () => {
        const d = new FixtureDriver(specOf('/a'));
        const me = String(++n);
        opened.push(`open ${me}`);
        const { close } = d;
        d.close = async () => { await gate; opened.push(`close ${me}`); await close.call(d); };
        return d;
      },
    });
  };
  const go = async (execute: ReturnType<typeof makeExecutor>, job: Job, signal = new AbortController().signal) => {
    const events: JobEvent[] = [];
    await execute(job, { emit: async (e) => { events.push(e); }, signal, lost: false, exchange: async () => ({ state: 'lost', commands: [] }) });
    return events.at(-1) as Extract<JobEvent, { type: 'finished' }>;
  };

  it('runs on a test site its settings allow', async () => {
    expect(await go(executor(allowed, []), open('w1'))).toMatchObject({ status: 'passed' });
  });

  it('runs with no setting at all, in settings that never mention it, and with no settings file', async () => {
    for (const settings of [undefined, { ...allowed, allowOpenWrites: false, sites: [{ origin: SITE, marking: 'test' as const }] }, { ...allowed, sites: [] }]) {
      expect(await go(executor(settings, []), open('w1'))).toMatchObject({ status: 'passed' });
    }
  });

  it('opens no browser on a site its settings mark live', async () => {
    const opened: string[] = [];
    expect(await go(executor({ ...allowed, sites: [{ origin: SITE, marking: 'live' }] }, opened), open('w1'))).toMatchObject({ status: 'error', summary: { error: 'writes_not_allowed', reason: expect.stringContaining('live') } });
    expect(opened).toEqual([]);
  });

  // One button, two hosts. The fake browser sends what its page sent through the job's real fence.
  const twoHosts = async (settings: RunnerSettings, writes: 'open' | 'none' = 'open') => {
    const arrived: string[] = [];
    const server = http.createServer((req, res) => { arrived.push(`${req.method ?? ''} ${req.headers.host ?? ''}${req.url ?? ''}`); req.resume(); res.writeHead(201).end(); });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const port = String((server.address() as AddressInfo).port);
    const origin = `http://localhost:${port}`;
    const shop = `http://shop.test:${port}`;
    const job = JSON.parse(JSON.stringify({ ...open('w1'), target: { ...open('w1').target, baseUrl: origin, baseUrls: { web: origin }, allowedOrigins: [origin] }, safety: { writes, rules: readOnlyRules([origin]) } })) as Job;
    const execute = makeExecutor({
      keyType: 'customer', version: '1.0.0', env: {}, lookup: async () => [{ address: '127.0.0.1', family: 4 }],
      settings: { ...settings, sites: [{ origin, marking: 'test', unattendedWrites: true }, ...settings.sites.map((x) => ({ ...x, origin: shop }))] },
      createDriver: (_s, o) => {
        const d = new FixtureDriver(JSON.parse(JSON.stringify(specOf('/a')).replaceAll(SITE, origin)) as FixtureSpec);
        const proxy = new URL(o.env['HOIKE_EGRESS_PROXY']!);
        const post = (url: string): Promise<number> => new Promise((done, fail) => {
          http.request({ host: proxy.hostname, port: proxy.port, path: url, method: 'POST', agent: false }, (r) => { r.resume(); done(r.statusCode ?? 0); }).on('error', fail).end();
        });
        d.readNetwork = async () => {
          const requests = [];
          for (const url of [`${origin}/own`, `${shop}/order?card=1`]) requests.push({ method: 'POST', url, status: await post(url) });
          return { requests, total: requests.length };
        };
        return d;
      },
    });
    const finished = await go(execute, job);
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
    return { arrived: arrived.map((x) => x.replaceAll(port, 'P')), writes: finished.summary.writes?.map((w) => ({ ...w, ...(w.host !== undefined ? { host: w.host.replace(port, 'P') } : {}) })), finished };
  };
  const none: RunnerSettings = { sites: [], allowOpenWrites: false, productionHosts: [] };

  it('never reaches a second site marked live from the page it changes, and does not list what was stopped as a write', async () => {
    const r = await twoHosts({ ...none, sites: [{ origin: 'http://x.test', marking: 'live' }] });
    expect(r.arrived).toEqual(['POST localhost:P/own']);
    expect(r.writes).toEqual([{ step: 0, method: 'POST', path: '/own', status: 201 }]);
    // The owner is told that their test site calls a live one, and Hoʻike reads it.
    expect(r.finished.summary.refused).toEqual([{ address: expect.stringMatching(/^http:\/\/shop\.test:\d+$/), why: expect.stringContaining('marked as a live site') }]);
    expect(acceptEvent(r.finished)).toMatchObject({ ok: true });
  });

  it('lists a write to another origin with its host', async () => {
    const r = await twoHosts(none);
    expect(r.arrived).toEqual(['POST localhost:P/own', 'POST shop.test:P/order?card=1']);
    expect(r.writes).toEqual([{ step: 0, method: 'POST', path: '/own', status: 201 }, { step: 0, method: 'POST', path: expect.stringMatching(/^\/order/), status: 201, host: 'shop.test:P' }]);
    expect(acceptEvent(r.finished)).toMatchObject({ ok: true }); // and Hoʻike reads it
    expect(r.finished.summary).not.toHaveProperty('refused');
  });

  it('runs one at a time on a site; a cancelled wait ends without a browser; one that only reads does not wait', async () => {
    const opened: string[] = [];
    let let1!: () => void;
    const execute = executor(allowed, opened, new Promise<void>((r) => { let1 = r; }));
    const first = go(execute, open('w1'));
    const second = go(execute, open('w2'));
    const stop = new AbortController();
    const third = go(execute, open('w3'), stop.signal);
    await expect.poll(() => opened).toEqual(['open 1']);
    stop.abort();
    expect(await third).toMatchObject({ status: 'error', summary: { cancelled: true } });
    const reads = go(execute, { ...jobOf('/a'), jobId: 'r1' } as Job);
    await expect.poll(() => opened).toEqual(['open 1', 'open 2']);
    let1();
    expect((await Promise.all([first, second, reads])).map((f) => f.status)).toEqual(['passed', 'passed', 'passed']);
    expect(opened.indexOf('open 3')).toBeGreaterThan(opened.indexOf('close 1'));
  });
});
