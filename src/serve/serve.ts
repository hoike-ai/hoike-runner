import { randomBytes } from 'node:crypto';
import { JOB_KINDS, RUNNER_LIMITS, type ClaimResponse, type FinishedEvent, type Job, type JobEvent, type RunnerInfo, type RunnerUpdate, type SessionAnswer, type SessionResponse } from '../contract/index.js';
import { toldOf, type UpdateOutcome } from '../update/update.js';
import { CONTRACT_VERSION } from '../contract/version.js';
import type { InboxWant } from '../control/step-schema.js';
import { harmless } from '../core/printable.js';
import { RunnerSaid } from '../core/runner-said.js';
import type { PictureSink } from '../job/picture.js';
import { secretStoreOf, type SecretStore } from '../secrets/store.js';
import { Blocked, BLOCKED_WORDS, KeyRefused, PictureNotSent, RequestRefused, Unavailable, type RecordingFile, type RunnerClient } from './client.js';
import type { ServeConfig } from './config.js';
import { describeError } from './describe-error.js';
import type { LiveLink } from './live.js';
import { Pool } from './pool.js';

export { Pool };

// `hoike-runner serve`: ask for work, hold each job on its lease, say what happened. Everything about a job's rules is in the job and in `execute`; this file only moves messages.

/** What `serve` hands an executor for one job. `emit` waits until Hoʻike has the event; it throws when the job can't go on (the lease is lost, or Hoʻike can't be reached). */
export interface JobRun {
  emit(event: JobEvent): Promise<void>;
  /** Aborted when Hoʻike says cancel, or when the lease is lost (`lost` is then true). */
  signal: AbortSignal;
  readonly lost: boolean;
  /** For a `session` job: gives Hoʻike answers and takes commands (`RunnerClient.session`). Says `lost` rather than throwing when the job can't go on. */
  exchange(body: { have: string[]; answers: SessionAnswer[]; waitMs: number }, signal?: AbortSignal): Promise<SessionResponse>;
  /** Only of an `own_sign_in` job: asks Hoʻike whether the session a person made may be kept. Throws when the job can't go on, as `emit` does. */
  mayKeep?(told: { followed: string[]; sites: string[] }): Promise<{ ok: true } | { ok: false; reason: string }>;
  /** Only of an `own_sign_in` job, when a window is open on this computer already: the role it is for. This job opens none. */
  otherWindow?: string;
  /**
   * Gives the code or a link in the mail to the job's own test account, waiting for the mail as long as a step may. Throws in words for a person when there is none, and as `emit` does when
   * the job can't go on. The value is a secret: whoever asked takes it out of everything. Absent: no mail can be read.
   */
  mail?(want: InboxWant, signal?: AbortSignal): Promise<string>;
  /** Puts a step's picture into Hoʻike's storage and gives its id. A throw says why it is not there, in words for whoever reads the run. Absent: pictures can't be sent. */
  keepPicture?: PictureSink['keep'];
  /** Puts the run's recording into Hoʻike's storage, once, and gives its id. Throws when it isn't there. Absent: recordings can't be sent. */
  sendRecording?(file: RecordingFile, signal: AbortSignal): Promise<string>;
  /** Shows the run to whoever watches it in Hoʻike. Absent: nobody can. */
  live?: LiveLink;
  /** What came with the lease for this job's sign-in. Only Hoʻike's own runner is ever sent any, and only it uses them. */
  secrets?: SecretStore;
}
/** Runs one job and ends with a `finished` event through `emit`. If it throws or returns without one, `serve` sends an error result. */
export type JobExecutor = (job: Job, run: JobRun) => Promise<void>;

export interface ServeOptions {
  client: Pick<RunnerClient, 'claim' | 'heartbeat' | 'events'> & Partial<Pick<RunnerClient, 'session' | 'ownSignIn' | 'inbox' | 'sendPicture' | 'sendRecording' | 'live' | 'frame' | 'release'>>;
  config: Pick<ServeConfig, 'concurrency'>;
  version: string;
  platform?: string;
  /** The kinds to ask for. Default: every kind, which a customer's runner and Hoʻike's own both do. A seam for tests. */
  kinds?: ReadonlyArray<Job['kind']>;
  execute: JobExecutor;
  signal: AbortSignal;
  log?: (line: string) => void;
  /** Seams for tests. */
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  /** Ends the loop once this many jobs have finished (tests, and `--once`). */
  stopAfterJobs?: number;
  claimWaitMs?: number;
  /** How long a step waits for its mail in all. A seam for tests. */
  mailTotalMs?: number;
  /** Where Hoʻike is, to name it when it can't be reached. */
  hoikeUrl?: string;
  retry?: { attempts: number; baseMs: number };
  /** The source commit stamped into this release. Sent with each claim; without it, Hoʻike offers no update. */
  source?: string;
  /** How this runner updates itself. Absent: it never does, and says when one is available. */
  updates?: Updates;
  /** The places for jobs, shared by every product one runner serves. Default: one of its own, `config.concurrency` places. */
  pool?: Pool;
  /** Called at each answer to a claim that isn't a refusal: Hoʻike took this runner. */
  claimed?: () => void;
  /** The release number stamped into this release (`release.ts`). Sent with each claim, so that a Hoʻike pinned to an older one doesn't offer it a step back. */
  release?: number;
  /** Aborted: ask for no more work, let the jobs held finish, and end (the product is no longer served, or is served again otherwise). `signal` still stops them. */
  drain?: AbortSignal;
  /** The saved secrets' values by name, so that a failed job's message never prints one. */
  secretValues?: () => Readonly<Record<string, string>>;
}

export interface Updates {
  /** Read at each offer, so a change of the setting counts without a restart. */
  auto(): boolean;
  /** Installs the offered release. Called only when no job is held by any product, and nothing is claimed meanwhile. */
  install(offer: RunnerUpdate): Promise<UpdateOutcome>;
  /**
   * Why this computer won't install the offered release, when it won't (`installs.ts`: an older release than the one running, or one that stopped here before), asked before
   * anything waits for it: a release that is refused drains no product's jobs.
   */
  refuses?(offer: RunnerUpdate): string | undefined;
  /** The line a person runs to update by hand. */
  manual: string;
  /** How long to wait before trying again when another update is under way on this computer. Default 1 minute. */
  busyMs?: number;
  /** How long to wait before starting an update: a moment between 0 and 60 seconds, so that the runners Hoʻike offers a release to don't all ask GitHub at once. */
  jitterMs?: () => number;
  now?: () => number;
}

/** The longest a runner waits before it tries an update again. */
export const RETRY_MAX_MS = 60 * 60_000;

/** How often a runner Hoʻike refuses as too old asks again, whenever its next try is: Hoʻike hears why it isn't updated, and a new release it offers is tried at once. */
export const ASK_AGAIN_MS = 5 * 60_000;

/**
 * How long to wait after an update didn't install for the `times`-th time running: a minute, doubling, at most an hour, or when GitHub said (`saidUntil`) if later; a little more at
 * random.
 */
export function retryDelay(times: number, saidUntil: number | undefined, now: number, random: () => number = Math.random): number {
  const doubling = Math.min(RETRY_MAX_MS, 60_000 * 2 ** Math.max(0, times - 1));
  const said = saidUntil !== undefined ? Math.max(0, saidUntil - now) : 0;
  const base = Math.min(RETRY_MAX_MS, Math.max(doubling, said));
  return Math.min(RETRY_MAX_MS, Math.round(base * (1 + 0.1 * random())));
}

const clock = (t: number): string => new Date(t).toTimeString().slice(0, 5);

/** A claim is a long poll. When products wait for a place behind it, it is kept short, so that each one is asked for in turn. */
const SHARED_CLAIM_WAIT_MS = 5_000;

/** How `serve` ended: `updated` names the release now installed, which the caller starts in place of this one. */
export interface Served { jobs: number; updated?: string }

/** A picture is evidence: it is tried again, but a storage that is down does not hold up the run. */
const PICTURE_ATTEMPTS = 3;

const defaultSleep = (ms: number, signal: AbortSignal): Promise<void> => new Promise((resolve) => {
  const t = setTimeout(done, ms);
  function done(): void { clearTimeout(t); signal.removeEventListener('abort', done); resolve(); }
  signal.addEventListener('abort', done, { once: true });
});

interface Held { jobId: string; leaseId: string; abort: AbortController; lost: boolean; done: Promise<void> }

/** Runs until `signal` aborts, a key is refused, or `stopAfterJobs` jobs have finished. Resolves when every held job is over. A refused key throws `KeyRefused`. */
export async function serve(opts: ServeOptions): Promise<Served> {
  // Much of what it logs is Hoʻike’s words, or a page’s: all of it is filtered.
  const log = (line: string): void => { opts.log?.(harmless(line)); };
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

  const stopping = (): boolean => opts.signal.aborted || opts.drain?.aborted === true || fatal !== undefined || (opts.stopAfterJobs !== undefined && finishedJobs >= opts.stopAfterJobs);
  // What the claim loop waits on: a drain ends its waits too, but never a job's.
  const looping = opts.drain !== undefined ? AbortSignal.any([opts.signal, opts.drain]) : opts.signal;
  const pool = opts.pool ?? new Pool(opts.config.concurrency);
  pool.loops++;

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
        else log(`heartbeat failed: ${err instanceof Blocked ? `${BLOCKED_WORDS} (status ${String(err.status)})` : errorName(err)}`);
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
      // News beside the job's result: sent once, and the job goes on without it. What became of a recording never costs a run its result.
      const letGo = event.type === 'stage' || event.type === 'recording';
      let last: unknown;
      for (let attempt = 0; attempt < retry.attempts; attempt++) {
        try {
          const res = await opts.client.events({ jobId: job.jobId, leaseId: job.leaseId }, [event]);
          // It may have got there after the job's own end. A lease that is lost is found by the next event that counts, or the next heartbeat.
          if (letGo && res.state === 'lost') return;
          if (res.state === 'lost') { h.lost = true; abort.abort(); throw new Error('the lease is lost'); }
          if (res.state === 'cancel') abort.abort();
          if (event.type === 'finished') {
            sentFinished = true;
            if (event.status === 'error' && event.summary.reason !== undefined) log(`job ${job.jobId}: ${event.summary.reason.replace(/\s+/g, ' ')}`);
          }
          return;
        } catch (err) {
          if (h.lost || err instanceof KeyRefused) { if (err instanceof KeyRefused) fatal = err; h.lost = true; abort.abort(); throw err; }
          if (event.type === 'recording') log(`job ${job.jobId}: Hoʻike could not be told of its recording: ${errorName(err)}`);
          if (!(err instanceof Unavailable) || letGo) throw err;
          if (err instanceof Blocked && !(last instanceof Blocked)) log(`job ${job.jobId}: can’t send its results: ${err.detail}. I’ll keep trying.`);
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
    const mayKeep: JobRun['mayKeep'] = job.kind !== 'own_sign_in' || opts.client.ownSignIn === undefined ? undefined : async (told) => {
      for (let attempt = 0; attempt < retry.attempts && !h.lost; attempt++) {
        try {
          const res = await opts.client.ownSignIn!({ jobId: job.jobId, leaseId: job.leaseId }, told, abort.signal);
          if (res.state === 'lost') break;
          return res.state === 'keep' ? { ok: true } : { ok: false, reason: res.reason };
        } catch (err) {
          // Stopped, and not lost: the job still says how it ended.
          if (abort.signal.aborted) throw err;
          if (err instanceof KeyRefused) { fatal = err; break; }
          if (!(err instanceof Unavailable)) throw err;
          await sleep(retry.baseMs * 2 ** attempt, abort.signal);
        }
      }
      h.lost = true;
      abort.abort();
      throw new Error('the lease is lost');
    };
    const { client } = opts;
    const mail: JobRun['mail'] = client.inbox === undefined ? undefined : async (want, signal) => {
      const wanted = want.want === 'code' ? 'code' : 'link';
      // One question, however often it is asked: an answer that got lost on the way is given again, not used up.
      const ask = randomBytes(16).toString('hex');
      const stopped = signal !== undefined ? AbortSignal.any([abort.signal, signal]) : abort.signal;
      const totalMs = opts.mailTotalMs ?? RUNNER_LIMITS.inboxTotalMs;
      const until = Date.now() + totalMs;
      let unreached: Unavailable | undefined;
      for (let failures = 0; !h.lost; ) {
        const left = until - Date.now();
        if (stopped.aborted) throw new RunnerSaid(`the job was stopped while it waited for a mail with a ${wanted}`);
        if (left <= 0) {
          throw new RunnerSaid(unreached !== undefined ? `Hoʻike could not be asked for the ${wanted} in the mail: ${unreached.detail}`
            : `no mail with a ${wanted} came to the test account’s address within ${String(Math.round(totalMs / 1000))} seconds. Check that the app sends mail there, and to addresses it hasn’t seen before`);
        }
        const asked = Date.now();
        try {
          const res = await client.inbox!({ jobId: job.jobId, leaseId: job.leaseId }, { ask, ...want, waitMs: Math.min(RUNNER_LIMITS.inboxWaitMs, left) }, stopped);
          unreached = undefined;
          failures = 0;
          if (res.state === 'found') return res.value;
          if (res.state === 'refused') throw new RunnerSaid(res.reason);
          if (res.state === 'lost') break;
          // An answer that did not wait (Hoʻike is stopping) is not asked for again at once.
          if (Date.now() - asked < 1_000) await sleep(Math.min(1_000, left), stopped);
        } catch (err) {
          if (stopped.aborted) continue;
          if (err instanceof KeyRefused) { fatal = err; break; }
          if (!(err instanceof Unavailable)) throw err;
          unreached = err;
          await sleep(Math.min(retry.baseMs * 2 ** Math.min(failures++, 4), left), stopped);
        }
      }
      h.lost = true;
      abort.abort();
      throw new Error('the lease is lost');
    };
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
    const leased = answer.secrets !== undefined ? secretStoreOf(answer.secrets) : undefined;
    // The window has no place of its own among the jobs, and there is one at a time. Hoʻike isn't asked for another meanwhile, but a claim that was out already may bring one.
    const hasWindow = job.kind === 'own_sign_in' && pool.openWindow(job.work.roleName);
    const otherWindow = job.kind === 'own_sign_in' && !hasWindow ? pool.window : undefined;
    const lease = { jobId: job.jobId, leaseId: job.leaseId };
    const live: LiveLink | undefined = client.live === undefined || client.frame === undefined ? undefined
      : { ask: (watching, signal) => client.live!(lease, watching, signal), send: (message, signal) => client.frame!(lease, message, signal) };
    const run: JobRun = { emit, exchange, ...(otherWindow !== undefined ? { otherWindow } : {}), ...(mayKeep !== undefined ? { mayKeep } : {}), ...(mail !== undefined ? { mail } : {}), ...(keepPicture !== undefined ? { keepPicture } : {}), ...(client.sendRecording !== undefined ? { sendRecording: (file, signal) => client.sendRecording!({ jobId: job.jobId, leaseId: job.leaseId }, file, signal) } : {}), ...(live !== undefined ? { live } : {}), ...(leased !== undefined ? { secrets: leased } : {}), signal: abort.signal, get lost() { return h.lost; } };
    held.set(job.jobId, h);
    h.done = (async (): Promise<void> => {
      log(`job ${job.jobId}: ${job.kind} started`);
      let why = 'it ended without a result';
      try {
        await opts.execute(job, run);
      } catch (err) {
        // Its own words could hold a secret nobody registered: they are for this computer's log alone.
        why = `an error of its own${err instanceof Error && err.name !== 'Error' ? ` (${errorName(err)})` : ''}`;
        log(`job ${job.jobId}: failed: ${describeError(err, { ...opts.secretValues?.(), ...leased?.values() })}`);
      }
      if (!sentFinished && !h.lost) {
        // The executor ended without a result. Hoʻike would call it lost after the lease runs out; say what happened now.
        const at = Date.now();
        const event: FinishedEvent = {
          contract: CONTRACT_VERSION, jobId: job.jobId, type: 'finished', at, status: 'error',
          summary: { steps: job.kind === 'journey' || job.kind === 'sweep' ? job.work.steps.length : 0, error: 'runner_failed', reason: `The runner stopped before it finished this job: ${why}. Run it again; the runner’s log says more.` },
          usage: { browserSeconds: 0, bytesCaptured: 0, bytesUploaded: 0, picturesTaken: 0, picturesKept: 0, bytesRecorded: 0 },
        };
        await emit(event).catch(() => undefined);
      }
      held.delete(job.jobId);
      finishedJobs++;
      if (hasWindow) pool.closeWindow(); else pool.release();
      log(`job ${job.jobId}: over`);
    })();
  };

  // Why the last claim failed: said once, and again only when the reason changes.
  let problem: string | undefined;
  // The release Hoʻike offers, from its latest answer; whether that answer refused this one as too old; and what was last said about updating, said once.
  const { updates } = opts;
  const now = updates?.now ?? Date.now;
  let offer: RunnerUpdate | undefined;
  let tooOld = false;
  let notTryingBefore = 0;
  let updateSaid: string | undefined;
  let updated: string | undefined;
  // Whether the wait before this update is over, and how many tries running didn't install it.
  let waited = false;
  let failedTimes = 0;
  // Said to Hoʻike with each claim, at most one of them: what the update offered waits for, or why it didn't install (or can't be tried).
  let updateWait: RunnerInfo['updateWait'];
  let updateProblem: RunnerInfo['updateProblem'];
  // What Hoʻike last said when it refused this runner as too old: logged once while it says the same.
  let refusedSaid: string | undefined;
  const sayOnce = (line: string): void => { if (line !== updateSaid) log(line); updateSaid = line; };
  /** The update didn't install: it is tried again, after a longer wait each time. Hoʻike hears `told` with the next claim, which a runner that is too old makes at once. */
  const tryLater = (told: string, line: string): void => {
    failedTimes++;
    notTryingBefore = now() + retryDelay(failedTimes, undefined, now());
    updateWait = undefined;
    updateProblem = told;
    sayOnce(tooOld
      ? `${line} Hoʻike no longer takes this version, so this runner gets no work until it is updated. I’ll try again at ${clock(notTryingBefore)}. To update by hand: ${updates?.manual ?? ''}`
      : `${line} This version keeps working meanwhile, and I’ll try again later. To update by hand: ${updates?.manual ?? ''}`);
    tooOld = false;
  };
  const runnerInfo = (auto: boolean | undefined): RunnerInfo => ({
    version: opts.version, ...(opts.platform !== undefined ? { platform: opts.platform } : {}),
    ...(opts.source !== undefined ? { source: opts.source, autoUpdate: auto === true } : {}),
    ...(opts.source !== undefined && opts.release !== undefined && opts.release > 0 ? { release: opts.release } : {}),
    ...(opts.source !== undefined && updateWait !== undefined ? { updateWait } : {}),
    ...(opts.source !== undefined && updateProblem !== undefined ? { updateProblem } : {}),
  });
  try {
  while (!stopping()) {
    if (offer !== undefined && updates !== undefined && updates.auto() && now() >= notTryingBefore) {
      // A release this computer won't install is refused here, before anything waits for it.
      const refused = updates.refuses?.(offer);
      if (refused !== undefined) {
        tryLater(refused, `Not installing ${offer.source}, which a Hoʻike offers: ${refused}.`);
        continue;
      }
      if (!waited) {
        // A moment first, so that every runner offered this release doesn't ask GitHub at once. Jobs go on meanwhile.
        waited = true;
        await sleep(Math.max(0, Math.min(60_000, updates.jitterMs?.() ?? Math.random() * 60_000)), looping);
        continue;
      }
      waited = false;
      const wanted = offer;
      // While it waits for a job to finish, Hoʻike is told so now and then, without asking for work (nothing is claimed meanwhile).
      let telling: NodeJS.Timeout | undefined;
      const { release } = opts.client;
      if (!pool.idle && release !== undefined && opts.source !== undefined) {
        updateWait = 'job';
        updateProblem = undefined;
        const info = runnerInfo(true);
        const tell = (): void => { void release.call(opts.client, info, stop.signal).catch(() => undefined); };
        tell();
        telling = setInterval(tell, 5 * 60_000);
        telling.unref?.();
      }
      if (pool.window !== undefined) sayOnce(`The update to ${wanted.source} waits: a sign-in window for ${pool.window} is open on this computer.`);
      // Between jobs only, for every product this runner serves: nothing more is claimed, and the update starts once every job is over.
      const out = await pool.alone(async () => {
        clearInterval(telling);
        if (opts.signal.aborted) return undefined;
        log(`updating to ${wanted.source}`);
        return updates.install(wanted);
      }).finally(() => { clearInterval(telling); });
      if (out === undefined) break;
      if (out.kind === 'installed') { updated = out.source; break; }
      if (out.kind === 'busy') {
        // Another update is under way here (`hoike-runner update`, say): it will do. Not a failure.
        notTryingBefore = now() + (updates.busyMs ?? 60_000);
        updateWait = 'busy';
        updateProblem = undefined;
        tooOld = false;
        sayOnce(`Not updating now: ${out.why}. I’ll try again in a minute.`);
        continue;
      }
      if (out.kind === 'limited') {
        failedTimes++;
        notTryingBefore = now() + retryDelay(failedTimes, out.until, now());
        // Said once, when it starts: the waits after that grow, up to an hour.
        if (updateWait !== 'limited') sayOnce(`GitHub is limiting how often this computer may ask it, so the update to ${wanted.source} waits. I’ll try again at ${clock(notTryingBefore)}.`);
        updateWait = 'limited';
        updateProblem = undefined;
        tooOld = false;
        continue;
      }
      tryLater(toldOf(out), out.kind === 'unreachable' ? `Not updating now: ${out.why}.` : `The update to ${wanted.source} didn’t install: ${out.why}.`);
      continue;
    }
    if (tooOld) {
      // Refused, with an update that can't be tried yet: wait, then ask again.
      await sleep(Math.max(1_000, Math.min(ASK_AGAIN_MS, notTryingBefore - now())), looping);
      tooOld = false;
    }
    // A place for the job this claim may bring: given back when it brings none.
    if (!(await pool.acquire(looping))) break;
    // The job that gave this place back may have been the last one wanted.
    if (stopping()) { pool.release(); break; }
    let placeTaken = true;
    try {
      const auto = updates?.auto();
      const waitMs = opts.claimWaitMs ?? (pool.loops > pool.size ? SHARED_CLAIM_WAIT_MS : RUNNER_LIMITS.claimWaitMs);
      const answer = await opts.client.claim({ runner: runnerInfo(auto), kinds: (opts.kinds ?? JOB_KINDS).filter((k) => k !== 'own_sign_in' || pool.window === undefined), free: Math.min(pool.free + 1, 100), waitMs }, looping);
      backoff = 1_000;
      problem = undefined;
      if (answer.update?.source !== offer?.source) {
        // Another release, or none any more: nothing that was so of the one before counts.
        failedTimes = 0;
        notTryingBefore = 0;
        updateWait = undefined;
        updateProblem = undefined;
      }
      offer = answer.update;
      if (answer.status !== 'refused') {
        opts.claimed?.();
        refusedSaid = undefined;
        // It works as it is, and updating it is left to a person: no problem.
        if (auto !== true) updateProblem = undefined;
      }
      if (offer !== undefined && auto !== true && answer.status !== 'refused') {
        sayOnce(`Update available: Hoʻike’s current runner is ${offer.source}, and this one is ${opts.source ?? opts.version}. ${updates !== undefined ? `Auto-update is off; to update: ${updates.manual}` : 'Get the newest runner release and start it again.'}`);
      }
      if (answer.status === 'job') { placeTaken = false; start(answer); }
      else if (answer.status === 'refused') {
        if (answer.code === 'runner_too_old' && updates !== undefined) {
          // Never the end of a release: it updates itself, however many tries that takes, or goes on asking until a person has updated it.
          tooOld = true;
          if (answer.message !== refusedSaid) log(answer.message);
          refusedSaid = answer.message;
          if (offer === undefined || auto !== true) {
            notTryingBefore = now() + ASK_AGAIN_MS;
            updateWait = undefined;
            updateProblem = offer === undefined ? 'Hoʻike offers it no release to install' : 'auto-update is off on that computer';
            sayOnce(`This runner gets no work until it is updated: ${offer === undefined ? 'Hoʻike offers it no release to install' : 'auto-update is off'}. To update by hand: ${updates.manual}`);
          }
          continue;
        }
        // Too old and no release, too new, or revoked: waiting won't change it.
        fatal = answer.code === 'key_revoked' ? new KeyRefused(401) : new RequestRefused(426, answer.code);
        log(answer.message);
      }
    } catch (err) {
      if (placeTaken) { placeTaken = false; pool.release(); }
      if (looping.aborted) break;
      if (err instanceof KeyRefused) { fatal = err; break; }
      const why = claimProblem(err, opts.hoikeUrl);
      if (why !== problem) log(why);
      problem = why;
      await sleep(backoff, looping);
      backoff = Math.min(backoff * 2, 30_000);
    } finally {
      if (placeTaken) pool.release();
    }
  }
  } finally {
    pool.loops--;
  }

  // Stopping: let held jobs finish, unless this is a shutdown (then ask them to stop).
  if (opts.signal.aborted) for (const h of held.values()) h.abort.abort();
  await Promise.allSettled([...held.values()].map((h) => h.done));
  stop.abort();
  await heartbeats;
  if (fatal !== undefined) throw fatal;
  return { jobs: finishedJobs, ...(updated !== undefined ? { updated } : {}) };
}

/** In words for whoever is watching the runner. A refused key is not here: that ends the runner. */
function claimProblem(err: unknown, hoikeUrl = 'Hoʻike'): string {
  if (err instanceof Blocked) return `Can’t use ${hoikeUrl}: ${BLOCKED_WORDS} (status ${String(err.status)}). Check for a firewall, proxy, VPN or network sign-in page; I’ll keep trying.`;
  if (err instanceof Unavailable) return `Can’t reach ${hoikeUrl} (${err.detail}). Check your internet connection; I’ll keep trying.`;
  if (err instanceof RequestRefused && err.code === 'runners_off') return 'Hoʻike isn’t accepting runners right now: they are turned off on the server. I’ll keep trying.';
  if (err instanceof RequestRefused) return `Hoʻike refused the request for work (${err.code}, ${String(err.status)}). I’ll keep trying.`;
  return `Asking Hoʻike for work failed (${describeError(err)}). I’ll keep trying.`;
}

const errorName = (e: unknown): string => (e instanceof Error ? e.name : 'error');
