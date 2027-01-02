import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { describe, expect, it } from 'vitest';
import { CONTRACT_VERSION, acceptEvent, readOnlyRules, type Job, type JobEvent, type RunnerSettings, type StepEvent } from '../contract/index.js';
import { FixtureDriver, type BrowserDriver, type FixtureSpec } from '../core/driver.js';
import type { Capture, CaptureOptions, Recording } from '../capture/index.js';
import type { Watch } from '../local/watch.js';
import { RecordingNotSent, RequestRefused, Unavailable } from './client.js';
import { makeExecutor } from './execute.js';
import { serve, type JobRun } from './serve.js';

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
const jobOf = (path: string, over: { capture?: 'light' | 'full' } = {}): Job => ({
  contract: CONTRACT_VERSION, jobId: 'job1', leaseId: 'lease1', kind: 'journey', capture: over.capture ?? 'full', maxSeconds: 60,
  target: { product: { id: 'p' }, environment: { id: 'e', name: 's' }, baseUrl: SITE, baseUrls: { web: SITE }, allowedOrigins: [SITE], refusedHosts: [] },
  signIn: { how: 'visitor', role: 'anonymous' }, safety: { writes: 'none', rules: readOnlyRules([SITE]) }, browser: { device: 'Desktop' },
  work: {
    journeyId: 'j', name: 'j', role: 'anonymous', window: {}, templates: { tag: 'hk000001' }, steps: [{ event: { kind: 'navigate', payload: path } }],
    checks: [],
  },
} as unknown as Job);

async function run(path: string, o: Parameters<typeof jobOf>[1] = {}, over: Partial<JobRun> = {}) {
  const events: JobEvent[] = [];
  const execute = makeExecutor({ keyType: 'customer', version: '1.0.0', env: {}, lookup: async () => [{ address: '93.184.216.34', family: 4 }], createDriver: () => new FixtureDriver(specOf(path)) });
  await execute(jobOf(path, o), { emit: async (e) => { events.push(e); }, signal: new AbortController().signal, lost: false, exchange: async () => ({ state: 'lost', commands: [] }), ...over });
  const finished = events.at(-1) as Extract<JobEvent, { type: 'finished' }>;
  return { finished, steps: events.filter((e): e is StepEvent => e.type === 'step'), pictures: events.flatMap((e) => (e.type === 'picture' ? [[e.step, e.picture]] : [])) };
}

describe('a job\'s checks', () => {
  it('run: a page that shows an error fails its step', async () => {
    const { finished, steps } = await run('/bad');
    expect(finished).toMatchObject({ status: 'failed', summary: { failedSteps: [0] } });
    expect(steps[0]!.screenChecks.find((c) => c.checkId === 'ui/no-error-surface')?.status).toBe('fail');
    expect((await run('/a')).finished.status).toBe('passed');
  });
});

describe('a journey that is filmed', () => {
  const MADE: Recording = { path: '/nowhere/r.tar', bytes: 4_000, sha256: 'a'.repeat(64), ms: 9_000, width: 1280, height: 577, frames: 3, partial: false, startedAt: 1_000, markers: [{ step: 0, at: 0 }], spans: [] } as Recording;
  interface Set_ { log?: (line: string) => void; failed?: string; recording?: boolean; camera?: boolean; made?: Recording | undefined; start?: () => Promise<Capture>; send?: JobRun['sendRecording'] | undefined; endMs?: number; stop?: () => Promise<Recording | undefined>; signal?: AbortSignal; path?: string; live?: JobRun['live']; watch?: Pick<Watch, 'run'>; keyType?: 'hosted' }
  const film = async (o: Set_ = {}) => {
    const said: string[] = [];
    const events: JobEvent[] = [];
    let given: CaptureOptions | undefined;
    const capture: Capture = {
      ...(o.failed !== undefined ? { failed: o.failed } : {}), state: 'shown', live: () => undefined, newest: async () => ({ seq: 1, at: 1, width: 1, height: 1, jpeg: new Uint8Array([7]) }), setSecrets: () => undefined,
      signIn: (on) => { if (on) said.push('sign-in'); }, mark: (step) => { said.push(`mark ${String(step)}`); },
      stop: async () => { said.push('stop'); if (o.stop !== undefined) return o.stop(); return 'made' in o ? o.made : MADE; }, discard: async () => { said.push('discard'); },
    };
    const job = { ...jobOf(o.path ?? '/a'), ...(o.recording === false ? {} : { recording: { fps: 5, maxBytes: 1_000_000, frameBytes: 1_000 } }) } as Job;
    const execute = makeExecutor({
      keyType: o.keyType ?? 'customer', version: '1.0.0', env: o.keyType === 'hosted' ? { HOIKE_EGRESS_PROXY: 'http://proxy:3128' } : {}, lookup: async () => [{ address: '93.184.216.34', family: 4 }],
      ...(o.watch !== undefined ? { watch: o.watch } : {}), ...(o.log !== undefined ? { log: o.log } : {}),
      createDriver: () => {
        const d = new FixtureDriver(specOf(o.path ?? '/a')) as FixtureDriver & Pick<BrowserDriver, 'watchFront'>;
        if (o.camera !== false) d.watchFront = () => ({ again: () => undefined, stop: () => undefined });
        return d;
      },
      film: { start: o.start ?? (async (given_) => { given = given_; said.push('start'); return capture; }), ...(o.endMs !== undefined ? { endMs: o.endMs } : {}) },
    });
    const sendRecording = 'send' in o ? o.send : async () => { said.push('send'); return 'rec_1'; };
    await execute(job, {
      emit: async (e) => { events.push(e); said.push(e.type); }, signal: o.signal ?? new AbortController().signal, lost: false, exchange: async () => ({ state: 'lost', commands: [] }), ...(sendRecording !== undefined ? { sendRecording } : {}), ...(o.live !== undefined ? { live: o.live } : {}),
    });
    const recording = events.flatMap((e) => (e.type === 'recording' ? [e.recording] : []));
    expect(events.every((e) => acceptEvent(JSON.parse(JSON.stringify(e))).ok)).toBe(true);
    return { said, recording, given, finished: events.at(-1) as Extract<JobEvent, { type: 'finished' }> };
  };

  it('starts once the browser is ready, marks each step, and is sent before the result, which follows', async () => {
    const r = await film();
    expect(r.said.filter((x) => !['stage', 'picture'].includes(x))).toEqual(['start', 'started', 'mark 0', 'step', 'stop', 'send', 'recording', 'finished', 'discard']);
    expect(r.given).toMatchObject({ fps: 5, maxBytes: 1_000_000, frameBytes: 1_000 });
    // Only the capture's own leak test may film a page as it is.
    expect(r.given).not.toHaveProperty('unscrubbed');
    expect(r.recording).toEqual([{ kept: true, recordingId: 'rec_1', ms: 9_000, width: 1280, height: 577, markers: [{ step: 0, at: 0 }], spans: [] }]);
    expect(r.finished).toMatchObject({ status: 'passed', usage: { bytesRecorded: 4_000 } });
  });

  it('is not when the job does not ask for it: no capture, no word of it', async () => {
    const r = await film({ recording: false });
    expect(r.said).not.toContain('start');
    expect(r.recording).toEqual([]);
    expect(r.finished.usage.bytesRecorded).toBe(0);
  });

  it('says why there is no recording, and its result is what it would have been', async () => {
    const stopped = new AbortController();
    const cases: Array<[string, Set_]> = [
      ['capture_failed', { camera: false }],
      ['capture_failed', { start: async () => { throw new Error('no worker'); } }],
      ['capture_failed', { stop: async () => { throw new Error('the worker went'); } }],
      ['capture_failed', { made: undefined, failed: 'its worker ended by itself (code 1)' }],
      ['no_pictures', { made: undefined }],
      ['upload_failed', { send: undefined }],
      ['upload_failed', { send: async () => { throw new Error('socket hang up'); } }],
      ['upload_failed', { send: async () => { throw new RecordingNotSent('upload_failed'); } }],
      ['refused', { send: async () => { throw new RecordingNotSent('refused'); } }],
      // It never listens to the signal, and the run goes on all the same.
      ['upload_timeout', { send: () => new Promise(() => undefined), endMs: 50 }],
      // The end of the capture counts toward the same limit.
      ['upload_timeout', { stop: () => new Promise(() => undefined), endMs: 50 }],
      ['cancelled', { signal: stopped.signal, send: async () => { stopped.abort(); throw new Error('stopped'); } }],
    ];
    for (const [reason, o] of cases) {
      const r = await film(o);
      expect(r.recording, reason).toEqual([{ kept: false, reason }]);
      if (reason !== 'cancelled') expect([r.finished.status, r.finished.usage.bytesRecorded], reason).toEqual(['passed', 0]);
    }
    expect((await film({ path: '/bad', made: undefined })).finished).toMatchObject({ status: 'failed', summary: { failedSteps: [0] } });
  });

  it('this computer’s log says why: a capture that broke is never called an upload that failed', async () => {
    const lineOf = async (o: Set_): Promise<string[]> => { const lines: string[] = []; await film({ ...o, log: (l) => lines.push(l) }); return lines.filter((l) => l.includes('recording')); };
    const no = 'job job1: no recording of this run: ';
    expect(await lineOf({ camera: false })).toEqual([`${no}capture_failed: this browser can’t be filmed`]);
    expect(await lineOf({ start: async () => { throw new Error('the capture could not start: no such file'); } })).toEqual([`${no}capture_failed: Error: the capture could not start: no such file`]);
    expect(await lineOf({ stop: async () => { throw new Error('the worker went'); } })).toEqual([`${no}capture_failed: Error: the worker went`]);
    expect(await lineOf({ made: undefined, failed: 'its worker ended by itself (code 1)' })).toEqual([`${no}capture_failed: its worker ended by itself (code 1)`]);
    expect(await lineOf({ send: undefined })).toEqual([`${no}upload_failed: this runner has no way to send one`]);
    expect(await lineOf({ send: async () => { throw new Unavailable('no answer in time'); } })).toEqual([`${no}upload_failed: Unavailable: Hoʻike could not be reached: no answer in time`]);
    // One that is there, one nobody asked for, and a page that could never be shown are no errors.
    expect([await lineOf({}), await lineOf({ recording: false, camera: false }), await lineOf({ made: undefined })]).toEqual([[], [], []]);
  });

  it('is shown to whoever watches, from before the browser opens to the end of the job', async () => {
    const sent: string[] = [];
    let ended = false;
    const live: NonNullable<JobRun['live']> = {
      ask: (watching, signal) => (watching ? new Promise((_r, no) => { signal.addEventListener('abort', () => { ended = true; no(new Error('stopped')); }); }) : Promise.resolve({ state: 'active', watching: true })),
      send: async (m) => { sent.push(`${m.state}${m.picture !== undefined ? ` ${String(m.picture[0])}` : ''}`); return { state: 'active', watching: true }; },
    };
    const r = await film({ live });
    expect(r.given).toMatchObject({ onFrame: expect.any(Function), onState: expect.any(Function) });
    expect(sent).toEqual(['shown 7']);
    expect(ended).toBe(true);
    // Not filmed: nothing to show, and nothing is asked.
    sent.length = 0; ended = false;
    await film({ live, recording: false });
    expect([sent, ended]).toEqual([[], false]);
  });

  it('with --watch is filmed for the page on this computer: nothing is kept or sent when the job asks for no recording', async () => {
    const page = (seen: string[]): Pick<Watch, 'run'> => ({
      run: ({ name, steps }) => {
        seen.push(`run ${name} of ${String(steps)}`);
        return { step: (i) => seen.push(`step ${String(i)}`), state: (s) => seen.push(s), frame: (f) => seen.push(`frame ${String(f.seq)}`), end: () => seen.push('end') };
      },
    });
    const seen: string[] = [];
    const r = await film({ recording: false, watch: page(seen) });
    expect(r.given).toMatchObject({ fps: 5, maxBytes: 0 });
    expect(r.said).not.toContain('send');
    expect(r.recording).toEqual([]);
    expect(r.finished).toMatchObject({ status: 'passed', usage: { bytesRecorded: 0 } });
    expect([seen[0], seen.at(-1)]).toEqual(['run j of 1', 'end']);
    expect(seen.slice(1, -1).sort()).toEqual(['frame 1', 'shown', 'step 0']);
    // One that is recorded is recorded and sent all the same.
    const both = await film({ watch: page([]) });
    expect(both.given).toMatchObject({ maxBytes: 1_000_000 });
    expect(both.recording).toMatchObject([{ kept: true }]);
    // Hoʻike's own runner shows nothing, whatever it is given.
    const hosted: string[] = [];
    await film({ recording: false, watch: page(hosted), keyType: 'hosted' });
    expect(hosted).toEqual([]);
  });

  it('a Hoʻike that can’t take the word of its recording still gets its result, unchanged, and the job keeps its lease', async () => {
    for (const no of [new Unavailable('status 503'), new RequestRefused(400, 'invalid_request')]) {
      const sent: JobEvent[] = [];
      const log: string[] = [];
      const job = { ...jobOf('/a'), recording: { fps: 5, maxBytes: 1_000_000, frameBytes: 1_000 } } as Job;
      await serve({
        config: { concurrency: 1 }, version: '1.0.0', kinds: ['journey'], signal: new AbortController().signal, stopAfterJobs: 1, retry: { attempts: 3, baseMs: 1 }, log: (l) => log.push(l),
        client: {
          claim: async () => ({ status: 'job', heartbeatSeconds: 15, leaseExpiresAt: 1, job }),
          heartbeat: async (jobs) => ({ jobs: jobs.map((j) => ({ ...j, state: 'active' as const })) }),
          events: async (_lease, [e]) => {
            sent.push(e!);
            if (e!.type === 'recording') throw no;
            return { accepted: 1, repeated: 0, state: 'active' as const };
          },
        },
        execute: makeExecutor({
          keyType: 'customer', version: '1.0.0', env: {}, lookup: async () => [{ address: '93.184.216.34', family: 4 }], createDriver: () => new FixtureDriver(specOf('/a')), log: (l) => log.push(l),
        }),
      });
      expect(sent.filter((e) => e.type === 'recording'), no.message).toHaveLength(1);
      expect(sent.at(-1), no.message).toMatchObject({ type: 'finished', status: 'passed' });
      expect(log.join('\n')).toMatch(/recording/);
    }
  });
});

describe('a first page that never settles', () => {
  /** Its look is another one each time it is read. */
  const restless = (): FixtureDriver => {
    const d = new FixtureDriver(specOf('/a'));
    const read = d.snapshot.bind(d);
    let n = 0;
    d.snapshot = async () => ({ ...(await read()), sig: `look ${String(++n)}` });
    return d;
  };
  const ended = async (job: Job): Promise<JobEvent[]> => {
    const events: JobEvent[] = [];
    const execute = makeExecutor({ keyType: 'customer', version: '1.0.0', env: {}, lookup: async () => [{ address: '93.184.216.34', family: 4 }], createDriver: restless });
    await execute(job, { emit: async (e) => { events.push(e); }, signal: new AbortController().signal, lost: false, exchange: async () => ({ state: 'lost', commands: [] }) });
    return events;
  };

  it('is told of by a crawl, which does not end there', async () => {
    const crawl = { ...jobOf('/a'), kind: 'crawl', work: { role: 'anonymous', startUrls: [`${SITE}/`], stopWhenFull: true, checks: [] } } as unknown as Job;
    const events = await ended(crawl);
    expect(events.at(-1)).toMatchObject({ type: 'finished', status: 'passed', skipped: [{ address: `${SITE}/`, reason: 'unsettled' }] });
    expect(events.filter((e) => e.type === 'step')).toHaveLength(1);
  });

  it('ends any other job', async () => {
    expect((await ended(jobOf('/a'))).at(-1)).toMatchObject({ type: 'finished', status: 'error', summary: { error: 'runner_error' } });
  });
});

describe('a job\'s pictures', () => {
  it('go where the run sends them, and are named after the step', async () => {
    const { finished, steps, pictures } = await run('/a', { capture: 'light' }, { keepPicture: async () => ({ pictureId: 'shot_1', sent: true }) });
    expect(steps[0]!.picture).toMatchObject({ kept: 'pending' });
    expect(pictures).toMatchObject([[0, { kept: 'stored', pictureId: 'shot_1' }]]);
    expect(finished.usage).toMatchObject({ picturesTaken: 1, picturesKept: 1, bytesRecorded: 0 });
    // Hoʻike has its exact bytes: nothing was sent.
    const there = await run('/a', { capture: 'light' }, { keepPicture: async () => ({ pictureId: 'shot_2', sent: false }) });
    expect(there.pictures).toMatchObject([[0, { kept: 'stored', pictureId: 'shot_2' }]]);
    expect(there.finished.usage).toMatchObject({ picturesTaken: 1, picturesKept: 0, bytesUploaded: 0 });
  });

  it('that can be sent nowhere are said to be missing, and why', async () => {
    expect((await run('/a')).pictures).toEqual([[0, { kept: 'none', reason: expect.stringContaining('can’t send pictures') }]]);
    const refused = await run('/a', {}, { keepPicture: async () => { throw new Error('storage said no'); } });
    expect([refused.finished.status, refused.pictures]).toEqual(['passed', [[0, { kept: 'none', reason: 'storage said no' }]]]);
  });
});

describe('a journey that changes the site', () => {
  const allowed: RunnerSettings = { sites: [{ origin: SITE, marking: 'test', unattendedWrites: true }], allowOpenWrites: false, refusedHosts: [] };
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
  const none: RunnerSettings = { sites: [], allowOpenWrites: false, refusedHosts: [] };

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
