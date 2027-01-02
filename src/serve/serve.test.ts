import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { CONTRACT_VERSION, type ClaimResponse, type Job, type OwnSignInResponse } from '../contract/index.js';
import { readOnlyRules } from '../contract/safety.js';
import { KeyRefused, RunnerClient, Unavailable } from './client.js';
import { ConfigError, readServeConfig } from './config.js';
import { refusedOffer } from '../update/update.js';
import { ASK_AGAIN_MS, Pool, RETRY_MAX_MS, retryDelay, serve, type JobExecutor } from './serve.js';

const KEY = 'hoike_rnk_0123456789abcdefghij';
const base = { HOIKE_URL: 'https://app.example.test/', HOIKE_RUNNER_KEY: KEY };

describe('readServeConfig', () => {
  it('reads a key from the environment or a mounted file, and trims the address', () => {
    expect(readServeConfig(base)).toMatchObject({ url: 'https://app.example.test', key: KEY, keyType: 'customer', concurrency: 1 });
    expect(readServeConfig({ HOIKE_URL: 'http://cp:8080', HOIKE_RUNNER_KEY_FILE: '/k' }, () => `${KEY}\n`).key).toBe(KEY);
  });
  it('says what to set, and never repeats the key', () => {
    const bad = (env: NodeJS.ProcessEnv, read?: (p: string) => string): string => { try { readServeConfig(env, read); } catch (e) { expect(e).toBeInstanceOf(ConfigError); return (e as Error).message; } return ''; };
    expect(bad({})).toMatch(/HOIKE_URL/);
    expect(bad({ HOIKE_URL: 'http://x' })).toMatch(/No runner key/);
    expect(bad({ ...base, HOIKE_RUNNER_KEY_FILE: '/k' })).toMatch(/not both/);
    expect(bad({ HOIKE_URL: 'http://x', HOIKE_RUNNER_KEY: 'hoike_rnk_short' })).not.toContain('short');
    expect(bad({ HOIKE_URL: 'http://x', HOIKE_RUNNER_KEY_FILE: '/nope' }, () => { throw new Error(KEY); })).not.toContain(KEY);
    expect(bad({ ...base, HOIKE_RUNNER_CONCURRENCY: '0' })).toMatch(/1 to 20/);
  });
  it('the hosted runner does not start without the egress proxy', () => {
    expect(() => readServeConfig({ ...base, HOIKE_RUNNER_TYPE: 'hosted' })).toThrow(/HOIKE_EGRESS_PROXY/);
    expect(readServeConfig({ ...base, HOIKE_RUNNER_TYPE: 'hosted', HOIKE_EGRESS_PROXY: 'http://egress:4750' }).keyType).toBe('hosted');
  });
  describe('the hosted runner key file', () => {
    const hosted = { HOIKE_URL: 'http://server:8080', HOIKE_RUNNER_TYPE: 'hosted', HOIKE_EGRESS_PROXY: 'http://egress:4750', HOIKE_RUNNER_KEY_FILE: '/run/secrets/hoike-runner-key' };
    const errno = (code: string): Error => Object.assign(new Error(code), { code });
    const said = (modeOf: (p: string) => number, read: (p: string) => string = () => KEY): string => {
      try { readServeConfig(hosted, read, modeOf); } catch (e) { expect(e).toBeInstanceOf(ConfigError); return (e as Error).message; }
      return '';
    };
    it('starts with a file only its owner can read', () => {
      expect(readServeConfig(hosted, () => `${KEY}\n`, () => 0o100400).key).toBe(KEY);
    });
    it('refuses a missing file, saying where it comes from', () => {
      const m = said(() => { throw errno('ENOENT'); });
      expect(m).toMatch(/is missing/);
      expect(m).toMatch(/does not start/);
    });
    it('refuses a file this user cannot read, naming uid 1000', () => {
      expect(said(() => { throw errno('EACCES'); })).toMatch(/uid 1000/);
      expect(said(() => 0o100400, () => { throw errno('EACCES'); })).toMatch(/cannot read it/);
    });
    it('refuses a world-readable file, and never prints the key', () => {
      for (const mode of [0o100644, 0o100604, 0o100444, 0o100666]) {
        const m = said(() => mode);
        expect(m).toMatch(/every user/);
        expect(m).toMatch(/0400/);
        expect(m).not.toContain(KEY);
      }
    });
    it('a customer runner is not held to the hosted mode rule (Docker and Kubernetes secrets are often 0644)', () => {
      const { HOIKE_RUNNER_TYPE: _t, HOIKE_EGRESS_PROXY: _p, ...customer } = hosted;
      expect(readServeConfig(customer, () => KEY, () => 0o100644).key).toBe(KEY);
    });
    it('checks a real file on disk', () => {
      const dir = mkdtempSync(join(tmpdir(), 'r8b-key-'));
      try {
        const file = join(dir, 'runner.key');
        const env = { ...hosted, HOIKE_RUNNER_KEY_FILE: file };
        expect(() => readServeConfig(env)).toThrow(/is missing/);
        writeFileSync(file, `${KEY}\n`);
        chmodSync(file, 0o644);
        expect(() => readServeConfig(env)).toThrow(/every user/);
        chmodSync(file, 0o400);
        expect(readServeConfig(env).key).toBe(KEY);
      } finally { rmSync(dir, { recursive: true, force: true }); }
    });
  });
});

const jobOf = (n: number): Extract<ClaimResponse, { status: 'job' }> => ({
  status: 'job', heartbeatSeconds: 1, leaseExpiresAt: 1,
  job: {
    contract: CONTRACT_VERSION, jobId: `job${String(n)}`, leaseId: `lease${String(n)}`, kind: 'journey', capture: 'light', maxSeconds: 60,
    target: { product: { id: 'p' }, environment: { id: 'e', name: 's' }, baseUrl: 'https://x.test', baseUrls: {}, allowedOrigins: ['https://x.test'], refusedHosts: [] },
    signIn: { how: 'visitor', role: 'anonymous' }, safety: { writes: 'none', rules: readOnlyRules(['https://x.test']) }, browser: { device: 'Desktop' },
    work: { journeyId: 'j', name: 'j', role: 'anonymous', window: {}, templates: { tag: 'hk000001' }, checks: [], steps: [] },
  } as unknown as Job,
});

/** A job that opens a window for a person to sign in as `role`. */
const windowJob = (n: number, role: string): Extract<ClaimResponse, { status: 'job' }> => {
  const answer = jobOf(n);
  return { ...answer, job: { ...answer.job, kind: 'own_sign_in', work: { role: role.toLowerCase(), roleName: role, startPath: '/' } } as unknown as Job };
};
const noJob = async (): Promise<ClaimResponse> => { await fastSleep(); return { status: 'none' }; };
const fastSleep = (): Promise<void> => new Promise((r) => setTimeout(r, 1));
/** A sleep that moves a made-up clock by what the claim loop waits, and not by the heartbeat loop's waits (15 s), which go on beside it. */
const clockSleep = (advance: (ms: number) => void) => (ms: number): Promise<void> => {
  if (ms !== 15_000) advance(ms);
  return new Promise((r) => setTimeout(r, 0));
};
const finishedEvent = (jobId: string) => ({ contract: CONTRACT_VERSION, jobId, type: 'finished', at: 1, status: 'passed', summary: { steps: 0 }, usage: { browserSeconds: 0, bytesCaptured: 0, bytesUploaded: 0, picturesTaken: 0, picturesKept: 0, bytesRecorded: 0 } }) as const;

describe('serve', () => {
  const opts = { config: { concurrency: 1 }, version: '1.0.0', kinds: ['journey'] as const, sleep: fastSleep, retry: { attempts: 3, baseMs: 1 } };

  it('logs a job’s reason, and Hoʻike’s own words, with no order for a CI system and nothing that turns the line', async () => {
    const said = 'Card\n::error::x ##[error]y \u202ez\u2069';
    const lines: string[] = [];
    const jobs: ClaimResponse[] = [jobOf(1), { status: 'refused', code: 'key_revoked', message: said }];
    await expect(serve({
      ...opts, kinds: ['journey'], signal: new AbortController().signal, log: (l) => { lines.push(l); },
      client: {
        claim: async () => jobs.shift() ?? noJob(),
        heartbeat: async (jobs) => ({ jobs: jobs.map((j) => ({ ...j, state: 'active' as const })) }),
        events: async () => ({ accepted: 1, repeated: 0, state: 'active' as const }),
      },
      execute: async (job, run) => { await run.emit({ ...finishedEvent(job.jobId), status: 'error', summary: { steps: 0, error: 'runner_failed', reason: said } }); },
    })).rejects.toThrow(KeyRefused);
    expect(lines).toContain('job job1: Card ::error::x #\u200b#[error]y z');
    expect(lines.join('\n')).not.toMatch(/^\s*::|##\[|\u202e|\u2069/m);
  });

  it('a stage that Hoʻike could not take is let go: it is not sent again, and the job keeps its lease', async () => {
    const sent: string[] = [];
    await serve({
      ...opts, kinds: ['journey'], signal: new AbortController().signal, stopAfterJobs: 1,
      client: {
        claim: async () => jobOf(1),
        heartbeat: async (jobs) => ({ jobs: jobs.map((j) => ({ ...j, state: 'active' as const })) }),
        events: async (_lease, [e]) => {
          sent.push(e!.type);
          if (e!.type === 'stage') throw new Unavailable('status 503');
          return { accepted: 1, repeated: 0, state: 'active' as const };
        },
      },
      execute: async (job, run) => {
        await expect(run.emit({ contract: CONTRACT_VERSION, jobId: job.jobId, type: 'stage', at: 1, step: 0, stage: 'page_ready' })).rejects.toThrow(Unavailable);
        expect([run.lost, run.signal.aborted]).toEqual([false, false]);
        await run.emit(finishedEvent(job.jobId));
      },
    });
    expect(sent).toEqual(['stage', 'finished']);
  });

  it('asks whether a person’s session may be kept until Hoʻike answers; one that lost the job is told nothing and sends nothing more', async () => {
    const told = { followed: ['https://idp.test'], sites: [] };
    const asking = async (answers: Array<OwnSignInResponse | Error>): Promise<{ said: unknown; asked: unknown[]; sent: string[] }> => {
      const [asked, sent]: [unknown[], string[]] = [[], []];
      let said: unknown;
      const jobs = [windowJob(1, 'Leader')];
      await serve({
        ...opts, kinds: ['own_sign_in'], signal: new AbortController().signal, stopAfterJobs: 1,
        client: {
          claim: async () => jobs.shift() ?? noJob(),
          heartbeat: async (jobs) => ({ jobs: jobs.map((j) => ({ ...j, state: 'active' as const })) }),
          events: async (_lease, events) => { sent.push(...events.map((e) => e.type)); return { accepted: 1, repeated: 0, state: 'active' as const }; },
          ownSignIn: async (lease, body) => { asked.push([lease, body]); const next = answers.shift()!; if (next instanceof Error) throw next; return next; },
        },
        execute: async (job, run) => {
          said = await run.mayKeep!(told).catch((err: Error) => err.message);
          if (!run.lost) await run.emit(finishedEvent(job.jobId));
        },
      });
      return { said, asked, sent };
    };
    const lease = { jobId: 'job1', leaseId: 'lease1' };
    expect(await asking([new Unavailable('status 503'), { state: 'keep' }])).toEqual({ said: { ok: true }, asked: [[lease, told], [lease, told]], sent: ['finished'] });
    expect(await asking([{ state: 'refused', reason: 'Production.' }])).toMatchObject({ said: { ok: false, reason: 'Production.' }, sent: ['finished'] });
    expect(await asking([{ state: 'lost' }])).toMatchObject({ said: 'the lease is lost', sent: [] });
    expect(await asking(Array.from({ length: 3 }, () => new Unavailable('down')))).toMatchObject({ said: 'the lease is lost', sent: [] });
  });

  describe('a window that a person signs in at', () => {
    /** A runner with one place. A window job ends when `close` is called; any other at once. */
    const runner = (answers: ClaimResponse[], over: Partial<Parameters<typeof serve>[0]> = {}) => {
      const [asked, ended, log]: [string[][], Array<[string, string | undefined]>, string[]] = [[], [], []];
      const pool = new Pool(1);
      let close!: () => void;
      const closed = new Promise<void>((r) => { close = r; });
      const { kinds: _seam, ...rest } = opts;
      const over_ = serve({
        ...rest, signal: new AbortController().signal, pool, log: (l) => { log.push(l); },
        client: {
          claim: async (req) => { asked.push(req.kinds); return answers.shift() ?? noJob(); },
          heartbeat: async (jobs) => ({ jobs: jobs.map((j) => ({ ...j, state: 'active' as const })) }),
          events: async () => ({ accepted: 1, repeated: 0, state: 'active' as const }),
        },
        execute: async (job, run) => {
          if (job.kind === 'own_sign_in' && run.otherWindow === undefined) await closed;
          ended.push([job.jobId, run.otherWindow]);
          await run.emit(finishedEvent(job.jobId));
        },
        ...over,
      });
      return { asked, ended, log, pool, close, over: over_ };
    };
    const until = async (so: () => boolean): Promise<void> => { while (!so()) await fastSleep(); };

    it('gives its place back: with one place, a journey runs beside it, and Hoʻike isn’t asked for another window until it closes', async () => {
      const r = runner([windowJob(1, 'Director'), jobOf(2)], { stopAfterJobs: 2 });
      await until(() => r.ended.length === 1);
      expect(r.ended).toEqual([['job2', undefined]]);
      expect(r.pool.window).toBe('Director');
      expect([r.asked[0]!.includes('own_sign_in'), r.asked[1]!.includes('own_sign_in')]).toEqual([true, false]);
      r.close();
      await r.over;
      expect(r.ended.map(([id]) => id)).toEqual(['job2', 'job1']);
      expect([r.pool.window, r.pool.free, r.pool.idle]).toEqual([undefined, 1, true]);
    });

    it('a second one that a claim brought anyway opens no window, and is told whose is open', async () => {
      const r = runner([windowJob(1, 'Director'), windowJob(2, 'Leader')], { stopAfterJobs: 2 });
      await until(() => r.ended.length === 1);
      expect(r.ended).toEqual([['job2', 'Director']]);
      expect(r.pool.window).toBe('Director');
      r.close();
      await r.over;
    });

    it('an update waits until it closes, and the log names it', async () => {
      const offered = { source: 'v2', url: 'https://x.test/v2.tgz' } as never;
      let installed = false;
      const r = runner([{ ...windowJob(1, 'Director'), update: offered }], { source: 'v1', updates: { auto: () => true, manual: 'update', jitterMs: () => 0, install: async () => { installed = true; return { kind: 'installed', source: 'v2' } as never; } } });
      await until(() => r.log.some((l) => l.includes('waits')));
      await fastSleep();
      expect(installed).toBe(false);
      expect(r.log).toContain('The update to v2 waits: a sign-in window for Director is open on this computer.');
      r.close();
      expect(await r.over).toMatchObject({ updated: 'v2' });
      expect(r.ended).toEqual([['job1', undefined]]);
    });
  });

  it('asks for every kind of job, a check that an environment answers and a crawl among them', async () => {
    const { kinds: _seam, ...rest } = opts;
    const asked: string[][] = [];
    await serve({
      ...rest, signal: new AbortController().signal, stopAfterJobs: 1,
      client: {
        claim: async (req) => { asked.push(req.kinds); return jobOf(1); },
        heartbeat: async (jobs) => ({ jobs: jobs.map((j) => ({ ...j, state: 'active' as const })) }),
        events: async () => ({ accepted: 1, repeated: 0, state: 'active' as const }),
      },
      execute: async (job, run) => { await run.emit(finishedEvent(job.jobId)); },
    });
    expect(asked[0]).toEqual(['journey', 'sweep', 'crawl', 'sign_in_check', 'session', 'reach', 'own_sign_in']);
  });

  it('claims one job at a time, sends its events with its lease, and ends with the job', async () => {
    const sent: unknown[] = [];
    let n = 0;
    const out = await serve({
      ...opts, signal: new AbortController().signal, stopAfterJobs: 2,
      client: {
        claim: async () => (n < 2 ? jobOf(++n) : { status: 'none' as const }),
        heartbeat: async (jobs) => ({ jobs: jobs.map((j) => ({ ...j, state: 'active' as const })) }),
        events: async (lease, events) => { sent.push([lease, events.map((e) => e.type)]); return { accepted: 1, repeated: 0, state: 'active' as const }; },
      },
      execute: async (job, run) => { await run.emit(finishedEvent(job.jobId)); },
    });
    expect(out.jobs).toBe(2);
    expect(sent).toEqual([[{ jobId: 'job1', leaseId: 'lease1' }, ['finished']], [{ jobId: 'job2', leaseId: 'lease2' }, ['finished']]]);
  });

  it('an executor that ends without a result gets an error result sent for it', async () => {
    const sent: Array<{ type: string; status?: string }> = [];
    await serve({
      ...opts, signal: new AbortController().signal, stopAfterJobs: 1,
      client: { claim: async () => jobOf(1), heartbeat: async (jobs) => ({ jobs: jobs.map((j) => ({ ...j, state: 'active' as const })) }), events: async (_l, events) => { sent.push(...(events as typeof sent)); return { accepted: 1, repeated: 0, state: 'active' as const }; } },
      execute: async () => { throw new Error('boom: password hunter2'); },
    });
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ type: 'finished', status: 'error', summary: { error: 'runner_failed' } });
    expect(JSON.stringify(sent)).not.toContain('hunter2');
  });

  it('cancel from a heartbeat aborts the job, which then finishes; lost sends nothing more', async () => {
    for (const state of ['cancel', 'lost'] as const) {
      const sent: string[] = [];
      const execute: JobExecutor = async (job, run) => {
        await new Promise<void>((resolve) => run.signal.addEventListener('abort', () => resolve(), { once: true }));
        await run.emit(finishedEvent(job.jobId)).catch(() => undefined);
      };
      await serve({
        ...opts, signal: new AbortController().signal, stopAfterJobs: 1, execute,
        client: {
          claim: async () => jobOf(1),
          heartbeat: async (jobs) => ({ jobs: jobs.map((j) => ({ ...j, state })) }),
          events: async (_l, events) => { sent.push(...events.map((e) => e.type)); return { accepted: 1, repeated: 0, state: 'active' as const }; },
        },
      });
      expect(sent).toEqual(state === 'cancel' ? ['finished'] : []);
    }
  });

  it('a lost lease answered to an event stops the job; an unreachable Hoʻike is retried then given up', async () => {
    let tries = 0;
    let aborted = false;
    await serve({
      ...opts, signal: new AbortController().signal, stopAfterJobs: 1,
      client: { claim: async () => jobOf(1), heartbeat: async (jobs) => ({ jobs: jobs.map((j) => ({ ...j, state: 'active' as const })) }), events: async () => { tries++; throw new Unavailable('down'); } },
      execute: async (job, run) => { run.signal.addEventListener('abort', () => { aborted = true; }); await run.emit(finishedEvent(job.jobId)).catch(() => undefined); },
    });
    expect(tries).toBe(3);
    expect(aborted).toBe(true);
  });

  it('a refused key ends serve with KeyRefused, and a revoked-key claim answer too', async () => {
    await expect(serve({ ...opts, signal: new AbortController().signal, client: { claim: async () => { throw new KeyRefused(401); }, heartbeat: async (jobs) => ({ jobs: jobs.map((j) => ({ ...j, state: 'active' as const })) }), events: async () => ({ accepted: 0, repeated: 0, state: 'active' as const }) }, execute: async () => undefined })).rejects.toBeInstanceOf(KeyRefused);
    await expect(serve({ ...opts, signal: new AbortController().signal, client: { claim: async () => ({ status: 'refused' as const, code: 'key_revoked' as const, message: 'revoked' }), heartbeat: async (jobs) => ({ jobs: jobs.map((j) => ({ ...j, state: 'active' as const })) }), events: async () => ({ accepted: 0, repeated: 0, state: 'active' as const }) }, execute: async () => undefined })).rejects.toBeInstanceOf(KeyRefused);
  });
});

describe('serve, when Hoʻike offers a newer release', () => {
  const opts = { config: { concurrency: 1 }, version: '1.0.0', kinds: ['journey'] as const, sleep: fastSleep, retry: { attempts: 3, baseMs: 1 }, source: 'a'.repeat(40) };
  const OFFER = { package: `https://codeload.github.com/hoike-ai/hoike-runner/tar.gz/${'c'.repeat(40)}`, source: 'b'.repeat(40) };
  const quiet = { heartbeat: async (jobs: Array<{ jobId: string; leaseId: string }>) => ({ jobs: jobs.map((j) => ({ ...j, state: 'active' as const })) }), events: async () => ({ accepted: 1, repeated: 0, state: 'active' as const }) };
  const MANUAL = "hoike-runner update --product 'shop'";

  it('says which release it is, installs the offered one between jobs, and ends to start as it', async () => {
    const asked: unknown[] = [];
    const installed: unknown[] = [];
    const lines: string[] = [];
    const out = await serve({
      ...opts, signal: new AbortController().signal, log: (l) => lines.push(l), execute: async () => undefined,
      client: { ...quiet, claim: async (req) => { asked.push(req.runner); return { status: 'none' as const, update: OFFER }; } },
      updates: { auto: () => true, manual: MANUAL, install: async (o) => { installed.push(o); return { kind: 'installed' as const, source: o.source }; } },
    });
    expect(out).toEqual({ jobs: 0, updated: OFFER.source });
    expect(asked).toEqual([{ version: '1.0.0', source: 'a'.repeat(40), autoUpdate: true }]);
    expect(installed).toEqual([OFFER]);
    expect(lines).toContain(`updating to ${OFFER.source}`);
  });

  it('does not update while a job is held, and claims nothing more until it is over', async () => {
    const order: string[] = [];
    let release!: () => void;
    const held = new Promise<void>((r) => { release = r; });
    let claims = 0;
    const done = serve({
      ...opts, signal: new AbortController().signal,
      client: { ...quiet, claim: async () => { claims++; order.push('claim'); return { ...jobOf(claims), update: OFFER }; } },
      execute: async (job, run) => { order.push('job'); await held; await run.emit(finishedEvent(job.jobId)); order.push('job over'); },
      updates: { auto: () => true, manual: MANUAL, install: async (o) => { order.push('install'); return { kind: 'installed' as const, source: o.source }; } },
    });
    await new Promise((r) => setTimeout(r, 30));
    expect(order).toEqual(['claim', 'job']);
    release();
    expect((await done).updated).toBe(OFFER.source);
    expect(order).toEqual(['claim', 'job', 'job over', 'install']);
  });

  it('with auto-update off, keeps working and says once that an update is available', async () => {
    const lines: string[] = [];
    let n = 0;
    let installs = 0;
    const out = await serve({
      ...opts, signal: new AbortController().signal, stopAfterJobs: 2, log: (l) => lines.push(l),
      client: { ...quiet, claim: async (req) => { expect(req.runner.autoUpdate).toBe(false); return { ...jobOf(++n), update: OFFER }; } },
      execute: async (job, run) => { await run.emit(finishedEvent(job.jobId)); },
      updates: { auto: () => false, manual: MANUAL, install: async () => { installs++; return { kind: 'failed' as const, why: 'x' }; } },
    });
    expect(out).toEqual({ jobs: 2 });
    expect(installs).toBe(0);
    const said = lines.filter((l) => l.startsWith('Update available'));
    expect(said).toHaveLength(1);
    expect(said[0]).toContain(MANUAL);
  });

  const TOO_OLD = { status: 'refused' as const, code: 'runner_too_old' as const, message: 'This runner is 1.0.0, and Hoʻike needs at least 2.0.0.' };

  it('a runner refused as too old updates itself', async () => {
    const out = await serve({
      ...opts, signal: new AbortController().signal, execute: async () => undefined, client: { ...quiet, claim: async () => ({ ...TOO_OLD, update: OFFER }) },
      updates: { auto: () => true, manual: MANUAL, install: async (o) => ({ kind: 'installed' as const, source: o.source }) },
    });
    expect(out.updated).toBe(OFFER.source);
  });

  it('refused as too old with an update that fails: never ends, tries again after longer and longer waits, and says why in its log and to Hoʻike', async () => {
    let t = 0;
    const lines: string[] = [];
    const tries: number[] = [];
    const said: Array<{ at: number; problem: string | undefined }> = [];
    const out = await serve({
      ...opts, signal: new AbortController().signal, log: (l) => lines.push(l), sleep: clockSleep((ms) => { t += ms; }), execute: async () => undefined,
      client: { ...quiet, claim: async (req) => { said.push({ at: t, problem: req.runner.updateProblem }); return { ...TOO_OLD, update: OFFER }; } },
      updates: {
        auto: () => true, manual: MANUAL, jitterMs: () => 0, now: () => t,
        install: async (o) => {
          tries.push(t);
          if (tries.length === 1) return { kind: 'refused' as const, why: 'hoike-ai/hoike-runner has no release 7' };
          return tries.length < 6 ? { kind: 'failed' as const, why: 'npm error code ENOSPC /Users/ana' } : { kind: 'installed' as const, source: o.source };
        },
      },
    });
    expect(out.updated).toBe(OFFER.source);
    const gaps = tries.slice(1).map((x, i) => x - tries[i]!);
    expect(gaps[0]!).toBeGreaterThanOrEqual(60_000);
    for (let i = 1; i < gaps.length; i++) expect(gaps[i]!).toBeGreaterThan(gaps[i - 1]!);
    // Hoʻike hears each reason at once, not after the wait, and in words that name nothing of this computer.
    expect(said[0]).toEqual({ at: 0, problem: undefined });
    expect(said[1]).toEqual({ at: tries[0], problem: 'hoike-ai/hoike-runner has no release 7' });
    expect(said.find((s) => s.problem?.includes('ENOSPC'))?.at).toBe(tries[1]);
    expect(said.some((s) => s.problem?.includes('ana'))).toBe(false);
    // And goes on hearing from it, however long the wait.
    for (let i = 1; i < said.length; i++) expect(said[i]!.at - said[i - 1]!.at).toBeLessThanOrEqual(ASK_AGAIN_MS);
    const failed = lines.filter((l) => l.includes('gets no work until it is updated'));
    expect(failed).toHaveLength(5);
    expect(failed[1]).toContain('npm error code ENOSPC');
    expect(failed[1]).toMatch(/I’ll try again at \d\d:\d\d\. To update by hand: /);
    expect(failed[1]).toContain(MANUAL);
    expect(lines.filter((l) => l === TOO_OLD.message)).toHaveLength(1);
  });

  it('refused as too old, a new release offered while it waits is tried at once', async () => {
    let t = 0;
    const NEXT = { ...OFFER, source: 'd'.repeat(40) };
    const tries: Array<{ at: number; source: string }> = [];
    let claims = 0;
    const out = await serve({
      ...opts, signal: new AbortController().signal, sleep: clockSleep((ms) => { t += ms; }), execute: async () => undefined,
      client: { ...quiet, claim: async () => { claims++; return { ...TOO_OLD, update: claims < 3 ? OFFER : NEXT }; } },
      updates: {
        auto: () => true, manual: MANUAL, jitterMs: () => 0, now: () => t,
        install: async (o) => {
          tries.push({ at: t, source: o.source });
          return o.source === NEXT.source ? { kind: 'installed' as const, source: o.source } : { kind: 'limited' as const, why: 'GitHub is limiting how often this computer may ask it', until: 30 * 60_000 };
        },
      },
    });
    expect(out.updated).toBe(NEXT.source);
    expect(tries).toEqual([{ at: 0, source: OFFER.source }, { at: ASK_AGAIN_MS, source: NEXT.source }]);
  });

  it.each([
    ['auto-update is off', false, OFFER, 'auto-update is off on that computer'],
    ['Hoʻike offers no release', true, undefined, 'Hoʻike offers it no release to install'],
  ])('refused as too old when %s: goes on asking, says so once in its log with the command, and to Hoʻike', async (_what, auto, update, problem) => {
    let t = 0;
    const lines: string[] = [];
    const said: Array<string | undefined> = [];
    const stop = new AbortController();
    const out = await serve({
      ...opts, signal: stop.signal, log: (l) => lines.push(l), sleep: clockSleep((ms) => { t += ms; }), execute: async () => undefined,
      client: { ...quiet, claim: async (req) => { said.push(req.runner.updateProblem); if (said.length === 4) stop.abort(); return { ...TOO_OLD, ...(update !== undefined ? { update } : {}) }; } },
      updates: { auto: () => auto, manual: MANUAL, now: () => t, install: async () => { throw new Error('not called'); } },
    });
    expect(out.updated).toBeUndefined();
    expect(said).toEqual([undefined, problem, problem, problem]);
    expect(lines.filter((l) => l.includes(MANUAL))).toHaveLength(1);
    expect(t).toBeGreaterThanOrEqual(3 * ASK_AGAIN_MS);
  });

  it('run from source, which can’t update itself, ends when it is refused as too old', async () => {
    await expect(serve({ ...opts, signal: new AbortController().signal, execute: async () => undefined, client: { ...quiet, claim: async () => TOO_OLD } })).rejects.toMatchObject({ code: 'runner_too_old' });
  });

  it('when GitHub can’t be reached, says so once, keeps working, and tries again later', async () => {
    let t = 0;
    const lines: string[] = [];
    const tries: number[] = [];
    let n = 0;
    const out = await serve({
      ...opts, signal: new AbortController().signal, log: (l) => lines.push(l), execute: async (job, run) => { await run.emit(finishedEvent(job.jobId)); },
      client: { ...quiet, claim: async () => { t += 60_000; n++; return n % 2 === 1 ? { ...jobOf(n), update: OFFER } : { status: 'none' as const, update: OFFER }; } },
      updates: {
        auto: () => true, manual: MANUAL, now: () => t,
        install: async (o) => { tries.push(t); return tries.length < 3 ? { kind: 'unreachable' as const, why: 'GitHub can’t be reached (TypeError)' } : { kind: 'installed' as const, source: o.source }; },
      },
    });
    expect(out.updated).toBe(OFFER.source);
    expect(tries).toHaveLength(3);
    expect(tries[1]! - tries[0]!).toBeGreaterThanOrEqual(60_000);
    expect(tries[2]! - tries[1]!).toBeGreaterThanOrEqual(120_000);
    expect(lines.filter((l) => l.startsWith('Not updating now'))).toHaveLength(1);
    expect(n).toBeGreaterThan(3);
  });

  it('waits a random moment of at most a minute before an update, jobs going on meanwhile', async () => {
    const waits: number[] = [];
    const out = await serve({
      ...opts, signal: new AbortController().signal, sleep: async (ms) => { waits.push(ms); },
      execute: async () => undefined, client: { ...quiet, claim: async () => ({ status: 'none' as const, update: OFFER }) },
      updates: { auto: () => true, manual: MANUAL, jitterMs: () => 42_000, install: async (o) => ({ kind: 'installed' as const, source: o.source }) },
    });
    expect(out.updated).toBe(OFFER.source);
    expect(waits).toContain(42_000);
    // Never longer than a minute, whatever it is given.
    const longest: number[] = [];
    await serve({
      ...opts, signal: new AbortController().signal, sleep: async (ms) => { longest.push(ms); },
      execute: async () => undefined, client: { ...quiet, claim: async () => ({ status: 'none' as const, update: OFFER }) },
      updates: { auto: () => true, manual: MANUAL, jitterMs: () => 10 * 60_000, install: async (o) => ({ kind: 'installed' as const, source: o.source }) },
    });
    expect(Math.max(...longest)).toBe(60_000);
  });

  it('with another update under way on this computer, tries again in a minute, never fails, even refused as too old', async () => {
    let t = 0;
    const lines: string[] = [];
    const tries: number[] = [];
    const answer = { status: 'refused' as const, code: 'runner_too_old' as const, message: 'too old', update: OFFER };
    const out = await serve({
      ...opts, signal: new AbortController().signal, log: (l) => lines.push(l), sleep: clockSleep((ms) => { t += ms; }),
      execute: async () => undefined, client: { ...quiet, claim: async () => answer },
      updates: {
        auto: () => true, manual: MANUAL, jitterMs: () => 0, now: () => t,
        install: async (o) => { tries.push(t); return tries.length < 3 ? { kind: 'busy' as const, why: 'another update of this runner is under way (process 9)' } : { kind: 'installed' as const, source: o.source }; },
      },
    });
    expect(out.updated).toBe(OFFER.source);
    expect(tries[1]! - tries[0]!).toBe(60_000);
    expect(lines.filter((l) => l.startsWith('Not updating now: another update'))).toHaveLength(1);
    expect(lines.join('\n')).not.toContain('To update by hand');
  });

  it('when GitHub limits this computer, waits longer each time up to an hour, says once when it tries again, and keeps working', async () => {
    let t = Date.parse('2026-12-20T10:00:00Z');
    const lines: string[] = [];
    const tries: number[] = [];
    let n = 0;
    const out = await serve({
      ...opts, signal: new AbortController().signal, log: (l) => lines.push(l), sleep: clockSleep((ms) => { t += ms; }),
      execute: async (job, run) => { await run.emit(finishedEvent(job.jobId)); },
      client: { ...quiet, claim: async () => { t += 60_000; return { ...jobOf(++n), update: OFFER }; } },
      updates: {
        auto: () => true, manual: MANUAL, jitterMs: () => 0, now: () => t,
        install: async (o) => { tries.push(t); return tries.length < 5 ? { kind: 'limited' as const, why: 'GitHub is limiting how often this computer may ask it' } : { kind: 'installed' as const, source: o.source }; },
      },
    });
    expect(out.updated).toBe(OFFER.source);
    const gaps = tries.slice(1).map((x, i) => x - tries[i]!);
    // A minute, two, four, eight: each one longer, with a little at random.
    for (let i = 1; i < gaps.length; i++) expect(gaps[i]!).toBeGreaterThan(gaps[i - 1]!);
    expect(gaps[0]!).toBeGreaterThanOrEqual(60_000);
    const said = lines.filter((l) => l.startsWith('GitHub is limiting'));
    expect(said).toHaveLength(1);
    expect(said[0]).toMatch(/I’ll try again at \d\d:\d\d\.$/);
    expect(n).toBeGreaterThan(5);
  });

  it('a wait before the next try doubles from a minute, is never more than an hour, and never less than GitHub said', () => {
    const now = 0;
    expect(retryDelay(1, undefined, now, () => 0)).toBe(60_000);
    expect(retryDelay(3, undefined, now, () => 0)).toBe(240_000);
    expect(retryDelay(20, undefined, now, () => 1)).toBe(RETRY_MAX_MS);
    expect(retryDelay(1, 15 * 60_000, now, () => 0)).toBe(15 * 60_000);
    expect(retryDelay(1, 5 * 60 * 60_000, now, () => 0)).toBe(RETRY_MAX_MS);
    expect(retryDelay(1, undefined, now, () => 0.5)).toBe(63_000);
  });

  it('two products in one runner: the update waits until neither holds a job, and nothing more is claimed meanwhile', async () => {
    const order: string[] = [];
    let releaseShop!: () => void;
    const shopHeld = new Promise<void>((r) => { releaseShop = r; });
    const pool = new Pool(2);
    const stopBlog = new AbortController();
    let blogClaims = 0;
    let shopClaims = 0;
    let installed = false;
    // shop: one long job, no update offered. blog: Hoʻike offers an update.
    const shop = serve({
      ...opts, pool, signal: stopBlog.signal, log: () => undefined,
      client: { ...quiet, claim: async () => {
        shopClaims++;
        if (shopClaims === 1) { order.push('shop claims a job'); return jobOf(100); }
        order.push(installed ? 'shop claims after install' : 'shop claims');
        await new Promise((r) => setTimeout(r, 2)); // a long poll, short
        return { status: 'none' as const };
      } },
      execute: async (job, run) => { order.push('shop job'); await shopHeld; await run.emit(finishedEvent(job.jobId)); order.push('shop job over'); },
    });
    await new Promise((r) => setTimeout(r, 10));
    const blog = serve({
      ...opts, pool, signal: stopBlog.signal, log: () => undefined,
      client: { ...quiet, claim: async () => { blogClaims++; await new Promise((r) => setTimeout(r, 2)); return { status: 'none' as const, update: OFFER }; } },
      execute: async () => undefined,
      updates: { auto: () => true, manual: MANUAL, jitterMs: () => 0, install: async (o) => { order.push('install'); installed = true; return { kind: 'installed' as const, source: o.source }; } },
    });
    await new Promise((r) => setTimeout(r, 30));
    expect(order).not.toContain('install');
    const claimsWhileWaiting = shopClaims;
    await new Promise((r) => setTimeout(r, 30));
    // While the update waits, shop asks for no more work.
    expect(shopClaims).toBe(claimsWhileWaiting);
    releaseShop();
    expect((await blog).updated).toBe(OFFER.source);
    stopBlog.abort();
    await shop;
    expect(order.indexOf('install')).toBeGreaterThan(order.indexOf('shop job over'));
    expect(blogClaims).toBe(1);
  });

  it('an offer this computer skips (an older release from another Hoʻike) is refused before anything waits: no product’s jobs are drained for it', async () => {
    let t = 0;
    const lines: string[] = [];
    const pool = new Pool(2);
    let installs = 0;
    let n = 0;
    let alone = 0;
    const real = pool.alone.bind(pool);
    pool.alone = (fn) => { alone++; return real(fn); };
    const out = await serve({
      ...opts, pool, signal: new AbortController().signal, log: (l) => lines.push(l), sleep: clockSleep((ms) => { t += ms; }), stopAfterJobs: 6,
      execute: async (job, run) => { await run.emit(finishedEvent(job.jobId)); },
      client: { ...quiet, claim: async () => { t += 60_000; return { ...jobOf(++n), update: OFFER }; } },
      updates: {
        auto: () => true, manual: MANUAL, jitterMs: () => 0, now: () => t,
        refuses: (o) => (o.source === OFFER.source ? 'it is release 20261101000000, older than release 20261201000000 that runs here' : undefined),
        install: async () => { installs++; return { kind: 'failed' as const, why: 'no' }; },
      },
    });
    expect(out.jobs).toBeGreaterThanOrEqual(6);
    expect(installs).toBe(0);
    expect(alone).toBe(0);
    // Said once, and not as a failure: this runner is newer than what that Hoʻike offers.
    expect(lines.filter((l) => l.includes('older than release'))).toEqual([
      `Not installing ${OFFER.source}, which a Hoʻike offers: it is release 20261101000000, older than release 20261201000000 that runs here. This version keeps working meanwhile, and I’ll try again later. To update by hand: ${MANUAL}`,
    ]);
    expect(lines.join('\n')).not.toContain('didn’t install');
  });

  it('an offer whose release number is older than this one is refused from that number, before `alone`: no job drained, nothing downloaded', async () => {
    let t = 0;
    const pool = new Pool(2);
    let installs = 0;
    let alone = 0;
    let n = 0;
    const real = pool.alone.bind(pool);
    pool.alone = (fn) => { alone++; return real(fn); };
    const older = { ...OFFER, release: 20261101000000 };
    const out = await serve({
      ...opts, pool, signal: new AbortController().signal, log: () => undefined, sleep: clockSleep((ms) => { t += ms; }), stopAfterJobs: 4,
      execute: async (job, run) => { await run.emit(finishedEvent(job.jobId)); },
      client: { ...quiet, claim: async () => { t += 60_000; return { ...jobOf(++n), update: older }; } },
      updates: {
        auto: () => true, manual: MANUAL, jitterMs: () => 0, now: () => t,
        refuses: (o) => refusedOffer(o, { floor: () => 20261201000000 }),
        install: async () => { installs++; return { kind: 'failed' as const, why: 'no' }; },
      },
    });
    expect(out.jobs).toBeGreaterThanOrEqual(4);
    expect(installs).toBe(0);
    expect(alone).toBe(0);
  });

  it('says in its claims why an update waits: GitHub limiting it, another update under way, and nothing once it is past', async () => {
    let t = 0;
    const said: Array<string | undefined> = [];
    let tries = 0;
    let n = 0;
    await serve({
      ...opts, signal: new AbortController().signal, sleep: clockSleep((ms) => { t += ms; }), stopAfterJobs: 8, release: 20261201000000,
      execute: async (job, run) => { await run.emit(finishedEvent(job.jobId)); },
      client: { ...quiet, claim: async (req) => { said.push(req.runner.updateWait); expect(req.runner.release).toBe(20261201000000); t += 60_000; return { ...jobOf(++n), ...(n < 6 ? { update: OFFER } : {}) }; } },
      updates: {
        auto: () => true, manual: MANUAL, jitterMs: () => 0, now: () => t,
        install: async () => { tries++; return tries === 1 ? { kind: 'limited' as const, why: 'GitHub is limiting how often this computer may ask it' } : { kind: 'busy' as const, why: 'another update' }; },
      },
    });
    expect(said[0]).toBeUndefined();
    expect(said).toContain('limited');
    expect(said).toContain('busy');
    // Not offered any more (the Hoʻike moved on): nothing to wait for.
    expect(said.at(-1)).toBeUndefined();
  });

  it('while an update waits for a job to finish, tells Hoʻike so, without asking for work', async () => {
    let release!: () => void;
    const held = new Promise<void>((r) => { release = r; });
    const told: Array<{ updateWait?: string | undefined }> = [];
    let claims = 0;
    const done = serve({
      ...opts, signal: new AbortController().signal,
      client: {
        ...quiet,
        claim: async () => { claims++; return { ...jobOf(claims), update: OFFER }; },
        release: async (runner) => { told.push(runner); return {}; },
      },
      execute: async (job, run) => { await held; await run.emit(finishedEvent(job.jobId)); },
      updates: { auto: () => true, manual: MANUAL, jitterMs: () => 0, install: async (o) => ({ kind: 'installed' as const, source: o.source }) },
    });
    await new Promise((r) => setTimeout(r, 30));
    expect(told).toEqual([expect.objectContaining({ source: 'a'.repeat(40), updateWait: 'job' })]);
    release();
    expect((await done).updated).toBe(OFFER.source);
    expect(claims).toBe(1);
  });

  it('drained: asks for no more work, lets the job it holds finish, and ends', async () => {
    const drain = new AbortController();
    let release!: () => void;
    const held = new Promise<void>((r) => { release = r; });
    let claims = 0;
    let aborted = false;
    const finished: string[] = [];
    const done = serve({
      ...opts, signal: new AbortController().signal, drain: drain.signal,
      client: {
        heartbeat: quiet.heartbeat,
        events: async (_l, events) => { for (const e of events) if (e.type === 'finished') finished.push(e.status); return { accepted: 1, repeated: 0, state: 'active' as const }; },
        claim: async (_req, signal) => {
          claims++;
          if (claims === 1) return jobOf(1);
          // A long poll, cut short by the drain.
          await new Promise((r) => { signal?.addEventListener('abort', r, { once: true }); });
          throw new Error('aborted');
        },
      },
      execute: async (job, run) => { run.signal.addEventListener('abort', () => { aborted = true; }); await held; await run.emit(finishedEvent(job.jobId)); },
    });
    await new Promise((r) => setTimeout(r, 20));
    drain.abort();
    await new Promise((r) => setTimeout(r, 20));
    expect(finished).toEqual([]);
    release();
    expect((await done).jobs).toBe(1);
    expect(finished).toEqual(['passed']);
    expect(aborted).toBe(false);
  });

  it('two products sharing one place: each gets its turn, and no more than one job is held at once', async () => {
    const pool = new Pool(1);
    const stop = new AbortController();
    let holding = 0;
    let most = 0;
    const got: string[] = [];
    const loop = (name: string) => serve({
      ...opts, pool, signal: stop.signal, stopAfterJobs: 3, claimWaitMs: 1,
      client: { ...quiet, claim: async () => jobOf(got.length + (name === 'a' ? 1000 : 2000)) },
      execute: async (job, run) => {
        holding++; most = Math.max(most, holding); got.push(name);
        await new Promise((r) => setTimeout(r, 2));
        await run.emit(finishedEvent(job.jobId));
        holding--;
      },
    });
    const [a, b] = await Promise.all([loop('a'), loop('b')]);
    expect(a.jobs + b.jobs).toBe(6);
    expect(most).toBe(1);
    // Taken in turn, never one product three times running.
    expect(got.join('')).not.toMatch(/aaa|bbb/);
  });

  it('a runner that can’t update itself (the container’s serve) says an update is available, and goes on', async () => {
    const lines: string[] = [];
    let n = 0;
    await serve({
      ...opts, signal: new AbortController().signal, stopAfterJobs: 1, log: (l) => lines.push(l),
      client: { ...quiet, claim: async (req) => { expect(req.runner).toEqual({ version: '1.0.0', source: 'a'.repeat(40), autoUpdate: false }); return { ...jobOf(++n), update: OFFER }; } },
      execute: async (job, run) => { await run.emit(finishedEvent(job.jobId)); },
    });
    expect(lines.some((l) => l.startsWith('Update available'))).toBe(true);
  });

  it('a runner with no stamped source says nothing about it', async () => {
    let runner: unknown;
    const { source: _none, ...unstamped } = opts;
    await serve({
      ...unstamped, signal: new AbortController().signal, stopAfterJobs: 1,
      client: { ...quiet, claim: async (req) => { runner = req.runner; return jobOf(1); } },
      execute: async (job, run) => { await run.emit(finishedEvent(job.jobId)); },
    });
    expect(runner).toEqual({ version: '1.0.0' });
  });
});

describe('sending a picture', () => {
  const lease = { jobId: 'job1', leaseId: 'lease1' };
  const picture = { step: 0, takenAt: 7, sha256: 'a'.repeat(64), image: { bytes: new Uint8Array([1, 2, 3]), contentType: 'image/png' as const } };
  const LINK = 'https://storage.example.test/k?sig=SECRETLINK';
  const uploads = { uploads: [{ ref: 'picture', pictureId: 'shot_1', have: false, method: 'PUT', url: LINK, headers: { 'content-type': 'image/png', 'Content-Length': '3', 'x-sum': 'q' }, expiresAt: 1 }] };
  const clientOf = (answers: Array<() => Response>, behindProxy = false) => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const client = new RunnerClient({ baseUrl: 'https://hoike.example.test', key: KEY, behindProxy, fetch: (async (url: string, init: RequestInit) => { calls.push({ url, init }); return answers[Math.min(calls.length, answers.length) - 1]!(); }) as unknown as typeof fetch });
    return { client, calls };
  };
  const link = (): Response => Response.json(uploads);

  it('puts the bytes at the link with the headers it came with, and never the key', async () => {
    const { client, calls } = clientOf([link, () => new Response('')]);
    expect(await client.sendPicture(lease, picture)).toEqual({ pictureId: 'shot_1', sent: true });
    expect(JSON.parse(calls[0]!.init.body as string)).toMatchObject({ ...lease, files: [{ step: 0, bytes: 3, contentType: 'image/png', sha256: picture.sha256, takenAt: 7 }] });
    expect(calls[1]).toMatchObject({ url: LINK, init: { method: 'PUT', body: picture.image.bytes, redirect: 'error' } });
    expect(calls[1]!.init.headers).toEqual({ 'content-type': 'image/png', 'x-sum': 'q' });
  });

  it('sends no bytes when Hoʻike has them already', async () => {
    const { client, calls } = clientOf([() => Response.json({ uploads: [{ ref: 'picture', pictureId: 'shot_2', have: true }] })]);
    expect(await client.sendPicture(lease, picture)).toEqual({ pictureId: 'shot_2', sent: false });
    expect(calls).toHaveLength(1);
  });

  it('says why it is not there, and never the link', async () => {
    const why = async (answers: Array<() => Response>, behindProxy?: boolean): Promise<string> => clientOf(answers, behindProxy).client.sendPicture(lease, picture).then(() => 'sent', (e: Error) => `${e.name}: ${e.message}`);
    expect(await why([() => Response.json({ error: 'not_configured' }, { status: 501 })])).toBe('PictureNotSent: the picture could not be sent: Hoʻike gave no link for it (not_configured, 501)');
    expect(await why([link, () => new Response('', { status: 403 })])).toBe('PictureNotSent: the picture could not be sent: storage answered 403');
    expect(await why([link], true)).toMatch(/egress proxy/);
    const down = await why([link, () => { throw new Error(LINK); }]);
    expect(down).toMatch(/^Unavailable/);
    expect(down).not.toContain('SECRETLINK');
  });

  it('is tried again when storage is down, then given up without ending the job', async () => {
    let tries = 0;
    let why = '';
    const sent: string[] = [];
    await serve({
      config: { concurrency: 1 }, version: '1.0.0', kinds: ['journey'], sleep: fastSleep, retry: { attempts: 3, baseMs: 1 }, signal: new AbortController().signal, stopAfterJobs: 1,
      client: {
        claim: async () => jobOf(1), heartbeat: async (jobs) => ({ jobs: jobs.map((j) => ({ ...j, state: 'active' as const })) }), sendPicture: async () => { tries++; throw new Unavailable('down'); },
        events: async (_l, events) => { sent.push(...events.map((e) => e.type)); return { accepted: 1, repeated: 0, state: 'active' as const }; },
      },
      execute: async (job, run) => { await run.keepPicture!(picture).catch((e: Error) => { why = e.message; }); await run.emit(finishedEvent(job.jobId)); },
    });
    expect([tries, sent]).toEqual([3, ['finished']]);
    expect(why).toMatch(/picture could not be sent/);
  });
});
