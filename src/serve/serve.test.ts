import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { CONTRACT_VERSION, type ClaimResponse, type Job } from '../contract/index.js';
import { readOnlyRules } from '../contract/safety.js';
import { KeyRefused, RunnerClient, Unavailable } from './client.js';
import { ConfigError, readServeConfig } from './config.js';
import { serve, type JobExecutor } from './serve.js';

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
  describe('the hosted runner key file (/run/hoike/runner.key)', () => {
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
    target: { product: { id: 'p' }, environment: { id: 'e', name: 's', kind: 'tested' }, baseUrl: 'https://x.test', baseUrls: {}, allowedOrigins: ['https://x.test'], productionHosts: [] },
    signIn: { how: 'visitor', role: 'anonymous' }, safety: { writes: 'none', rules: readOnlyRules(['https://x.test']) }, browser: { device: 'Desktop' },
    work: { journeyId: 'j', name: 'j', role: 'anonymous', window: {}, templates: { fixture: {}, tag: 'hk000001' }, checks: [], pictures: [], steps: [] },
  } as unknown as Job,
});

const fastSleep = (): Promise<void> => new Promise((r) => setTimeout(r, 1));
const finishedEvent = (jobId: string) => ({ contract: CONTRACT_VERSION, jobId, type: 'finished', at: 1, status: 'passed', summary: { steps: 0 }, usage: { browserSeconds: 0, bytesCaptured: 0, bytesUploaded: 0, picturesTaken: 0, picturesKept: 0 } }) as const;

describe('serve', () => {
  const opts = { config: { concurrency: 1 }, version: '1.0.0', kinds: ['journey'] as const, sleep: fastSleep, retry: { attempts: 3, baseMs: 1 } };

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

describe('sending a picture', () => {
  const lease = { jobId: 'job1', leaseId: 'lease1' };
  const picture = { step: 0, sha256: 'a'.repeat(64), image: { bytes: new Uint8Array([1, 2, 3]), contentType: 'image/png' as const } };
  const LINK = 'https://storage.example.test/k?sig=SECRETLINK';
  const uploads = { uploads: [{ ref: 'picture', pictureId: 'shot_1', method: 'PUT', url: LINK, headers: { 'content-type': 'image/png', 'Content-Length': '3', 'x-sum': 'q' }, expiresAt: 1 }] };
  const clientOf = (answers: Array<() => Response>, behindProxy = false) => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const client = new RunnerClient({ baseUrl: 'https://hoike.example.test', key: KEY, behindProxy, fetch: (async (url: string, init: RequestInit) => { calls.push({ url, init }); return answers[Math.min(calls.length, answers.length) - 1]!(); }) as unknown as typeof fetch });
    return { client, calls };
  };
  const link = (): Response => Response.json(uploads);

  it('puts the bytes at the link with the headers it came with, and never the key', async () => {
    const { client, calls } = clientOf([link, () => new Response('')]);
    expect(await client.sendPicture(lease, picture)).toBe('shot_1');
    expect(JSON.parse(calls[0]!.init.body as string)).toMatchObject({ ...lease, files: [{ step: 0, bytes: 3, contentType: 'image/png', sha256: picture.sha256 }] });
    expect(calls[1]).toMatchObject({ url: LINK, init: { method: 'PUT', body: picture.image.bytes, redirect: 'error' } });
    expect(calls[1]!.init.headers).toEqual({ 'content-type': 'image/png', 'x-sum': 'q' });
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
