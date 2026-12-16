import { RUNNER_LIMITS, type ClaimResponse, type FinishedEvent, type Job, type JobEvent, type SessionAnswer, type SessionResponse } from '../contract/index.js';
import { CONTRACT_VERSION } from '../contract/version.js';
import type { PictureSink } from '../picture/keeper.js';
import { secretStoreOf, type SecretStore } from '../secrets/store.js';
import { KeyRefused, PictureNotSent, RequestRefused, Unavailable, type RunnerClient } from './client.js';
import type { ServeConfig } from './config.js';

// `hoike-runner serve`: ask for work, hold each job on its lease, say what happened. Everything about a job's rules is in the job and in `execute`; this file only moves messages.

/** What `serve` hands an executor for one job. `emit` waits until Hoʻike has the event; it throws when the job can't go on (the lease is lost, or Hoʻike can't be reached). */
export interface JobRun {
  emit(event: JobEvent): Promise<void>;
  /** Aborted when Hoʻike says cancel, or when the lease is lost (`lost` is then true). */
  signal: AbortSignal;
  readonly lost: boolean;
  /** For a `session` job: gives Hoʻike answers and takes commands (`RunnerClient.session`). Says `lost` rather than throwing when the job can't go on. */
  exchange(body: { have: string[]; answers: SessionAnswer[]; waitMs: number }, signal?: AbortSignal): Promise<SessionResponse>;
  /** Puts a step's picture into Hoʻike's storage and gives its id. A throw says why it is not there, in words for whoever reads the run. Absent: pictures can't be sent. */
  keepPicture?: PictureSink['keep'];
  /** What came with the lease for this job's sign-in. Only Hoʻike's own runner is ever sent any, and only it uses them. */
  secrets?: SecretStore;
}
/** Runs one job and ends with a `finished` event through `emit`. If it throws or returns without one, `serve` sends an error result. */
export type JobExecutor = (job: Job, run: JobRun) => Promise<void>;

/** What a customer's own runner does, however it is started. Hoʻike's own is given no crawl: those run in Hoʻike's process. */
export const CUSTOMER_KINDS = ['journey', 'sweep', 'crawl', 'sign_in_check', 'session'] as const;

export interface ServeOptions {
  client: Pick<RunnerClient, 'claim' | 'heartbeat' | 'events'> & Partial<Pick<RunnerClient, 'session' | 'sendPicture'>>;
  config: Pick<ServeConfig, 'concurrency'>;
  version: string;
  platform?: string;
  /** The kinds the executor does. */
  kinds: ReadonlyArray<'journey' | 'sweep' | 'crawl' | 'sign_in_check' | 'session'>;
  execute: JobExecutor;
  signal: AbortSignal;
  log?: (line: string) => void;
  /** Seams for tests. */
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  /** Ends the loop once this many jobs have finished (tests, and `--once`). */
  stopAfterJobs?: number;
  claimWaitMs?: number;
  /** Where Hoʻike is, to name it when it can't be reached. */
  hoikeUrl?: string;
  retry?: { attempts: number; baseMs: number };
}

/** A picture is evidence: it is tried again, but a storage that is down does not hold up the run. */
const PICTURE_ATTEMPTS = 3;

const defaultSleep = (ms: number, signal: AbortSignal): Promise<void> => new Promise((resolve) => {
  const t = setTimeout(done, ms);
  function done(): void { clearTimeout(t); signal.removeEventListener('abort', done); resolve(); }
  signal.addEventListener('abort', done, { once: true });
});

interface Held { jobId: string; leaseId: string; abort: AbortController; lost: boolean; done: Promise<void> }

/** Runs until `signal` aborts, a key is refused, or `stopAfterJobs` jobs have finished. Resolves when every held job is over. A refused key throws `KeyRefused`. */
export async function serve(opts: ServeOptions): Promise<{ jobs: number }> {
  const log = opts.log ?? ((): void => undefined);
  const sleep = opts.sleep ?? defaultSleep;
  const held = new Map<string, Held>();
  let finishedJobs = 0;
  let fatal: Error | undefined;
  let heartbeatMs = 15_000;
  let backoff = 1_000;
  const retry = opts.retry ?? { attempts: 5, baseMs: 500 };
  // Ends the heartbeat loop with the serve loop, however that ended.
  const stop = new AbortController();
  opts.signal.addEventListener('abort', () => stop.abort(), { once: true });

  const stopping = (): boolean => opts.signal.aborted || fatal !== undefined || (opts.stopAfterJobs !== undefined && finishedJobs >= opts.stopAfterJobs);

  const heartbeats = (async (): Promise<void> => {
    while (!stop.signal.aborted) {
      await sleep(heartbeatMs, stop.signal);
      if (held.size === 0 || stop.signal.aborted) continue;
      try {
        const answer = await opts.client.heartbeat([...held.values()].map((h) => ({ jobId: h.jobId, leaseId: h.leaseId })));
        for (const a of answer.jobs) {
          const h = held.get(a.jobId);
          if (h === undefined || h.leaseId !== a.leaseId) continue;
          if (a.state === 'lost') { h.lost = true; h.abort.abort(); log(`job ${a.jobId}: lease lost, stopping`); }
          else if (a.state === 'cancel') { h.abort.abort(); log(`job ${a.jobId}: cancelled by Hoʻike`); }
        }
        // A job Hoʻike no longer lists has no lease for us.
        for (const h of held.values()) if (!answer.jobs.some((a) => a.jobId === h.jobId)) { h.lost = true; h.abort.abort(); }
      } catch (err) {
        if (err instanceof KeyRefused) { fatal = err; for (const h of held.values()) { h.lost = true; h.abort.abort(); } }
        else log(`heartbeat failed: ${errorName(err)}`);
      }
    }
  })();

  const start = (answer: Extract<ClaimResponse, { status: 'job' }>): void => {
    const { job } = answer;
    const abort = new AbortController();
    const h: Held = { jobId: job.jobId, leaseId: job.leaseId, abort, lost: false, done: Promise.resolve() };
    heartbeatMs = Math.max(1_000, Math.min(heartbeatMs, answer.heartbeatSeconds * 1000));
    let sentFinished = false;
    const emit = async (event: JobEvent): Promise<void> => {
      if (h.lost) throw new Error('the lease is lost');
      let last: unknown;
      for (let attempt = 0; attempt < retry.attempts; attempt++) {
        try {
          const res = await opts.client.events({ jobId: job.jobId, leaseId: job.leaseId }, [event]);
          if (res.state === 'lost') { h.lost = true; abort.abort(); throw new Error('the lease is lost'); }
          if (res.state === 'cancel') abort.abort();
          if (event.type === 'finished') sentFinished = true;
          return;
        } catch (err) {
          if (h.lost || err instanceof KeyRefused) { if (err instanceof KeyRefused) fatal = err; h.lost = true; abort.abort(); throw err; }
          if (!(err instanceof Unavailable)) throw err;
          last = err;
          await sleep(retry.baseMs * 2 ** attempt, opts.signal);
        }
      }
      h.lost = true;
      abort.abort();
      throw last instanceof Error ? last : new Error('Hoʻike could not be reached');
    };
    const exchange: JobRun['exchange'] = async (body, signal) => {
      const gone: SessionResponse = { state: 'lost', commands: [] };
      for (let attempt = 0; attempt < retry.attempts && !h.lost; attempt++) {
        try {
          if (opts.client.session === undefined) break;
          const res = await opts.client.session({ jobId: job.jobId, leaseId: job.leaseId }, body, signal);
          if (res.state === 'lost') break;
          if (res.state === 'cancel') abort.abort();
          return res;
        } catch (err) {
          if (signal?.aborted) return { state: 'active', commands: [] };
          if (err instanceof KeyRefused) { fatal = err; break; }
          log(`job ${job.jobId}: its session could not be reached: ${errorName(err)}`);
          if (!(err instanceof Unavailable)) break;
          await sleep(retry.baseMs * 2 ** attempt, opts.signal);
        }
      }
      h.lost = true;
      abort.abort();
      return gone;
    };
    const { client } = opts;
    const keepPicture: JobRun['keepPicture'] = client.sendPicture === undefined ? undefined : async (picture) => {
      for (let attempt = 1; ; attempt++) {
        try {
          return await client.sendPicture!({ jobId: job.jobId, leaseId: job.leaseId }, picture, abort.signal);
        } catch (err) {
          if (!(err instanceof Unavailable)) throw err;
          if (attempt >= PICTURE_ATTEMPTS || abort.signal.aborted) throw new PictureNotSent(err.detail);
          await sleep(retry.baseMs * 2 ** (attempt - 1), abort.signal);
        }
      }
    };
    const run: JobRun = { emit, exchange, ...(keepPicture !== undefined ? { keepPicture } : {}), ...(answer.secrets !== undefined ? { secrets: secretStoreOf(answer.secrets) } : {}), signal: abort.signal, get lost() { return h.lost; } };
    held.set(job.jobId, h);
    h.done = (async (): Promise<void> => {
      log(`job ${job.jobId}: ${job.kind} started`);
      try {
        await opts.execute(job, run);
      } catch (err) {
        log(`job ${job.jobId}: failed (${errorName(err)})`);
      }
      if (!sentFinished && !h.lost) {
        // The executor ended without a result. Hoʻike would call it lost after the lease runs out; say what happened now.
        const at = Date.now();
        const event: FinishedEvent = {
          contract: CONTRACT_VERSION, jobId: job.jobId, type: 'finished', at, status: 'error',
          summary: { steps: job.kind === 'journey' || job.kind === 'sweep' ? job.work.steps.length : 0, error: 'runner_failed', reason: 'The runner stopped before it finished this job.' },
          usage: { browserSeconds: 0, bytesCaptured: 0, bytesUploaded: 0, picturesTaken: 0, picturesKept: 0 },
        };
        await emit(event).catch(() => undefined);
      }
      held.delete(job.jobId);
      finishedJobs++;
      log(`job ${job.jobId}: over`);
    })();
  };

  // Why the last claim failed: said once, and again only when the reason changes.
  let problem: string | undefined;
  while (!stopping()) {
    const free = opts.config.concurrency - held.size;
    if (free < 1) { await Promise.race([...held.values()].map((h) => h.done)); continue; }
    try {
      const answer = await opts.client.claim({
        runner: { version: opts.version, ...(opts.platform !== undefined ? { platform: opts.platform } : {}) },
        kinds: [...opts.kinds], free: Math.min(free, 100), waitMs: opts.claimWaitMs ?? RUNNER_LIMITS.claimWaitMs,
      }, opts.signal);
      backoff = 1_000;
      problem = undefined;
      if (answer.status === 'job') start(answer);
      else if (answer.status === 'refused') {
        // Too old, too new or revoked: waiting won't change it.
        fatal = answer.code === 'key_revoked' ? new KeyRefused(401) : new RequestRefused(426, answer.code);
        log(answer.message);
      }
    } catch (err) {
      if (opts.signal.aborted) break;
      if (err instanceof KeyRefused) { fatal = err; break; }
      const why = claimProblem(err, opts.hoikeUrl);
      if (why !== problem) log(why);
      problem = why;
      await sleep(backoff, opts.signal);
      backoff = Math.min(backoff * 2, 30_000);
    }
  }

  // Stopping: let held jobs finish, unless this is a shutdown (then ask them to stop).
  if (opts.signal.aborted) for (const h of held.values()) h.abort.abort();
  await Promise.allSettled([...held.values()].map((h) => h.done));
  stop.abort();
  await heartbeats;
  if (fatal !== undefined) throw fatal;
  return { jobs: finishedJobs };
}

/** In words for whoever is watching the runner. A refused key is not here: that ends the runner. */
function claimProblem(err: unknown, hoikeUrl = 'Hoʻike'): string {
  if (err instanceof Unavailable) return `Can’t reach ${hoikeUrl} (${err.detail}). Check your internet connection; I’ll keep trying.`;
  if (err instanceof RequestRefused && err.code === 'runners_off') return 'Hoʻike isn’t accepting runners right now: they are turned off on the server. I’ll keep trying.';
  if (err instanceof RequestRefused) return `Hoʻike refused the request for work (${err.code}, ${String(err.status)}). I’ll keep trying.`;
  return `Asking Hoʻike for work failed (${errorName(err)}). I’ll keep trying.`;
}

const errorName = (e: unknown): string => (e instanceof Error ? e.name : 'error');
