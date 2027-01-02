import { setTimeout as delay } from 'node:timers/promises';
import type { z } from 'zod';
import {
  CONTRACT_VERSION, FRAME_TYPE, RECORDING_TYPE, RUNNER_LIMITS, accountResponseSchema, framePath, liveResponseSchema, claimResponseSchema, eventsResponseSchema, heartbeatResponseSchema, inboxResponseSchema, ownSignInResponseSchema, reachCheckResponseSchema, recordingResponseSchema, releaseResponseSchema,
  sessionResponseSchema, signInNamesResponseSchema, uploadResponseSchema, visitorJourneyResponseSchema,
  type AccountResponse, type ClaimRequest, type ClaimResponse, type EventsResponse, type HeartbeatResponse, type InboxRequest, type InboxResponse, type JobEvent, type LiveResponse, type NoRecordingReason, type OwnSignInResponse, type ReachCheckResponse, type ReleaseResponse,
  type RunnerInfo, type SessionAnswer, type SessionResponse, type SignInNeed, type VisitorJourneyResponse,
} from '../contract/index.js';
import type { KeptPicture, PictureSink } from '../job/picture.js';
import type { LiveMessage } from './live.js';
import { PutFailed, sendFile, sendThroughProxy, type PutAnswer } from './proxy-put.js';

// The runner's side of `/runner/v1`: POSTs with the key in `Authorization`. It never sends the key anywhere else and never puts it in an error. A picture's bytes go to the
// link Hoʻike gives for them, which is its own credential: it gets no key, and is never in an error either.

/** The key was refused (revoked, or not a runner key), in Hoʻike's own words. Nothing a retry would change. */
export class KeyRefused extends Error {
  constructor(readonly status: number) { super(`Hoʻike refused this runner's key (${String(status)}).`); this.name = 'KeyRefused'; }
}
/** Hoʻike answered, but the request can't be retried as it is (a 4xx that is not a lost lease). */
export class RequestRefused extends Error {
  constructor(readonly status: number, readonly code: string) { super(`Hoʻike refused the request: ${code} (${String(status)}).`); this.name = 'RequestRefused'; }
}
/** A network failure or a 5xx: try again. */
export class Unavailable extends Error {
  constructor(readonly detail: string) { super(`Hoʻike could not be reached: ${detail}`); this.name = 'Unavailable'; }
}

export const BLOCKED_WORDS = 'something between this computer and Hoʻike is blocking it';

/** A 401 or 403 that isn't Hoʻike's refusal of the key: a firewall, proxy, VPN or network sign-in page answered. Tried again, like any `Unavailable`. */
export class Blocked extends Unavailable {
  constructor(readonly status: number) {
    super(`${BLOCKED_WORDS} (status ${String(status)})`);
    this.name = 'Blocked';
  }
}

/** Throws what a 401 or 403 means: the key is refused only when the body carries Hoʻike's own code. Nothing for any other status. */
function checkAccess(status: number, json: unknown): void {
  if (status !== 401 && status !== 403) return;
  const body = json as { error?: unknown; code?: unknown } | undefined;
  if ([body?.error, body?.code].some((c) => c === 'key_revoked' || c === 'unauthorized')) throw new KeyRefused(status);
  throw new Blocked(status);
}

/** How long a call may take before it counts as unanswered. A call that sends a lot gets a second more for each 100 kB, and a long poll gets its wait and `waitGraceMs` more. */
const CALL_MS = 10_000;
const WAIT_GRACE_MS = 15_000;

/** A picture that is not in storage, and why, in words for whoever reads the run. Nothing a retry would change. */
export class PictureNotSent extends Error {
  constructor(why: string) { super(`the picture could not be sent: ${why}`); this.name = 'PictureNotSent'; }
}
const PICTURE_SECONDS = 20;
/** Before a recording's upload is tried once more. */
const UPLOAD_AGAIN_MS = 500;

/** The recording of a run is not in storage. Nothing tries it again. `why`, for this computer's log, is in the runner's own words. */
export class RecordingNotSent extends Error {
  constructor(readonly reason: Extract<NoRecordingReason, 'refused' | 'upload_failed'>, why: string = reason) { super(`the recording could not be sent: ${why}`); this.name = 'RecordingNotSent'; }
}
/** A run's recording, as it is on this computer's disk (`capture/recording.ts`). */
export interface RecordingFile { path: string; bytes: number; sha256: string; startedAt: number }

export type FetchFn = typeof fetch;

export class RunnerClient {
  private readonly fetch: FetchFn;
  constructor(private readonly opts: { baseUrl: string; key: string; fetch?: FetchFn; /** This runner reaches nothing but Hoʻike except through an egress proxy. */ behindProxy?: boolean; /** The proxy's address: with it, storage uploads go out through it (CONNECT). */ egressProxy?: string; now?: () => number; /** Seam for tests. */ timeouts?: { callMs?: number; waitGraceMs?: number } }) { this.fetch = opts.fetch ?? fetch; }

  /** `waitMs`: how long Hoʻike is asked to hold the request open before it answers. */
  private async post(path: string, body: unknown, signal?: AbortSignal, waitMs = 0): Promise<{ status: number; json: unknown }> {
    return this.send(`/runner/v1/${path}`, { 'content-type': 'application/json' }, JSON.stringify(body), signal, waitMs);
  }

  /** `path`: on Hoʻike, whole. */
  private async send(path: string, headers: Record<string, string>, body: string | Uint8Array | undefined, signal?: AbortSignal, waitMs = 0): Promise<{ status: number; json: unknown }> {
    const { callMs = CALL_MS, waitGraceMs = WAIT_GRACE_MS } = this.opts.timeouts ?? {};
    const timeout = AbortSignal.timeout((waitMs > 0 ? waitMs + waitGraceMs : callMs) + Math.floor((body?.length ?? 0) / 100_000) * 1000);
    let res: Response;
    let text: string;
    try {
      res = await this.fetch(`${this.opts.baseUrl}${path}`, {
        method: 'POST',
        headers: { ...headers, authorization: `Bearer ${this.opts.key}` },
        ...(body !== undefined ? { body: body as string | Uint8Array<ArrayBuffer> } : {}),
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      });
      // The answer's body is under the same time limit: an answer that stops half way is no answer.
      text = await res.text();
    } catch (err) {
      if (signal?.aborted) throw err;
      throw new Unavailable(timeout.aborted ? 'no answer in time' : err instanceof Error ? err.name : 'network error');
    }
    let json: unknown;
    try { json = text === '' ? undefined : JSON.parse(text); } catch { json = undefined; }
    return { status: res.status, json };
  }

  /**
   * Until when this runner says nothing of `release`, `updateWait` and `updateProblem`: a Hoʻike refused a message for naming one of them, so it is from before them. After an hour
   * they are tried again, in case it was updated meanwhile.
   */
  private plainUntil = 0;

  /** Posts a message that says what this runner is: to a Hoʻike from before `release`, `updateWait` and `updateProblem`, without them. */
  private async postInfo(path: string, body: { runner: RunnerInfo } & Record<string, unknown>, signal?: AbortSignal, waitMs = 0): Promise<{ status: number; json: unknown }> {
    const { release, updateWait, updateProblem, ...plain } = body.runner;
    const extra = release !== undefined || updateWait !== undefined || updateProblem !== undefined;
    const plainNow = (this.opts.now ?? Date.now)() < this.plainUntil;
    if (plainNow || !extra) return this.post(path, { contract: CONTRACT_VERSION, ...body, runner: plainNow ? plain : body.runner }, signal, waitMs);
    const first = await this.post(path, { contract: CONTRACT_VERSION, ...body }, signal, waitMs);
    // Only a refusal of those very fields says the Hoʻike is from before them: any other is answered as it is.
    if (first.status !== 400 || codeOf(first.json) !== 'invalid_request' || !namesInfoFields(first.json)) return first;
    this.plainUntil = (this.opts.now ?? Date.now)() + 60 * 60_000;
    return this.post(path, { contract: CONTRACT_VERSION, ...body, runner: plain }, signal, waitMs);
  }

  async claim(req: Omit<ClaimRequest, 'contract'>, signal?: AbortSignal): Promise<ClaimResponse> {
    const { status, json } = await this.postInfo('claim', req, signal, req.waitMs);
    checkAccess(status, json);
    if (status >= 500) throw new Unavailable(`status ${String(status)}`);
    if (status !== 200) throw new RequestRefused(status, codeOf(json));
    const parsed = claimResponseSchema.safeParse(json);
    // A job that does not parse is one this runner cannot do: say so rather than hang on it.
    if (!parsed.success) throw new RequestRefused(status, 'claim_answer_unreadable');
    return parsed.data;
  }

  /** Which runner release Hoʻike has now, when it differs from this one's `source`. A Hoʻike from before it answers 404: then none is offered. */
  async release(runner: RunnerInfo, signal?: AbortSignal): Promise<ReleaseResponse> {
    const { status, json } = await this.postInfo('release', { runner }, signal);
    checkAccess(status, json);
    if (status === 404) return {};
    if (status >= 500) throw new Unavailable(`status ${String(status)}`);
    const parsed = releaseResponseSchema.safeParse(json);
    if (status !== 200 || !parsed.success) throw new RequestRefused(status, codeOf(json));
    return parsed.data;
  }

  /** The secrets the roles this key may sign in as need, by name. A Hoʻike from before it answers 404: then none are known. */
  async signInNames(): Promise<SignInNeed[]> {
    const { status, json } = await this.post('sign-in-names', { contract: CONTRACT_VERSION });
    checkAccess(status, json);
    if (status === 404) return [];
    const parsed = signInNamesResponseSchema.safeParse(json);
    if (status !== 200 || !parsed.success) throw new RequestRefused(status, codeOf(json));
    return parsed.data.roles;
  }

  /** What the account says now of this key's product. `waitingFor`: why this runner takes no work at the moment. `inUse`: the test accounts it signs in with. */
  async account({ waitingFor, inUse }: { waitingFor?: string | undefined; inUse?: string[] | undefined } = {}, signal?: AbortSignal): Promise<AccountResponse> {
    return this.asked('account', { ...(waitingFor !== undefined ? { waitingFor: waitingFor.slice(0, 500) } : {}), ...(inUse !== undefined ? { inUse } : {}) }, accountResponseSchema, signal);
  }

  /** Has the key's runner open its product's address, and waits up to `waitMs` for what it found. */
  async reach(waitMs: number): Promise<ReachCheckResponse> {
    return this.asked('reach', { waitMs }, reachCheckResponseSchema, undefined, waitMs);
  }

  /** Starts setup's visitor journey, or reads the one named. */
  async visitorJourney(journeyRunId?: string): Promise<VisitorJourneyResponse> {
    return this.asked('visitor-journey', journeyRunId !== undefined ? { journeyRunId } : {}, visitorJourneyResponseSchema);
  }

  /** Posts one question and reads its answer. */
  private async asked<T>(path: string, body: object, answer: z.ZodType<T, z.ZodTypeDef, unknown>, signal?: AbortSignal, waitMs = 0): Promise<T> {
    const { status, json } = await this.post(path, { contract: CONTRACT_VERSION, ...body }, signal, waitMs);
    checkAccess(status, json);
    if (status >= 500) throw new Unavailable(`status ${String(status)}`);
    const parsed = answer.safeParse(json);
    if (status !== 200 || !parsed.success) throw new RequestRefused(status, codeOf(json));
    return parsed.data;
  }

  async heartbeat(jobs:Array<{ jobId: string; leaseId: string }>): Promise<HeartbeatResponse> {
    const { status, json } = await this.post('heartbeat', { contract: CONTRACT_VERSION, jobs });
    checkAccess(status, json);
    if (status >= 500) throw new Unavailable(`status ${String(status)}`);
    const parsed = heartbeatResponseSchema.safeParse(json);
    if (status !== 200 || !parsed.success) throw new RequestRefused(status, codeOf(json));
    return parsed.data;
  }

  /** `lost` comes back as an answer, not an error: a 409 means the lease is gone. */
  async events(lease: { jobId: string; leaseId: string }, events: JobEvent[]): Promise<EventsResponse> {
    const { status, json } = await this.post('events', { contract: CONTRACT_VERSION, ...lease, events });
    checkAccess(status, json);
    if (status === 409) return { accepted: 0, repeated: 0, state: 'lost' };
    if (status >= 500) throw new Unavailable(`status ${String(status)}`);
    const parsed = eventsResponseSchema.safeParse(json);
    if (status !== 200 || !parsed.success) throw new RequestRefused(status, codeOf(json));
    return parsed.data;
  }

  /**
   * Names the picture by its checksum, and puts its bytes where Hoʻike says, unless it has them. Gives the picture's id, which a step's event names; Hoʻike then checks that
   * what was sent is really there.
   */
  async sendPicture(lease: { jobId: string; leaseId: string }, { step, image, sha256, takenAt }: Parameters<PictureSink['keep']>[0], signal?: AbortSignal): Promise<KeptPicture> {
    const { contentType, bytes } = image;
    const { status, json } = await this.post('uploads', { contract: CONTRACT_VERSION, ...lease, files: [{ ref: 'picture', step, contentType, bytes: bytes.byteLength, sha256, takenAt }] }, signal);
    // A block in the way is tried again; a refused key is said as before, as a picture that got no link.
    try { checkAccess(status, json); } catch (err) { if (err instanceof Blocked) throw err; }
    if (status >= 500 && status !== 501) throw new Unavailable(`status ${String(status)}`);
    if (status !== 200) throw new PictureNotSent(`Hoʻike gave no link for it (${codeOf(json)}, ${String(status)})`);
    const parsed = uploadResponseSchema.safeParse(json);
    const link = parsed.success ? parsed.data.uploads[0] : undefined;
    if (link === undefined) throw new PictureNotSent('Hoʻike’s answer could not be read');
    if (link.have) return { pictureId: link.pictureId, sent: false };
    const viaProxy = this.viaProxy(link.url);
    if (viaProxy && this.opts.egressProxy === undefined) throw new PictureNotSent('this runner can’t reach picture storage through its egress proxy yet');
    const headers = withoutLength(link.headers);
    const timeout = AbortSignal.timeout(PICTURE_SECONDS * 1000);
    if (viaProxy) {
      let status: number;
      try {
        ({ status } = await sendThroughProxy(this.opts.egressProxy!, { url: link.url, method: link.method, headers }, bytes, signal ? AbortSignal.any([signal, timeout]) : timeout));
      } catch {
        throw new Unavailable('picture storage did not answer');
      }
      if (status >= 500) throw new Unavailable(`picture storage answered ${String(status)}`);
      if (status < 200 || status > 299) throw new PictureNotSent(`storage answered ${String(status)}`);
      return { pictureId: link.pictureId, sent: true };
    }
    let res: Response;
    try {
      res = await this.fetch(link.url, { method: link.method, headers, body: bytes as Uint8Array<ArrayBuffer>, redirect: 'error', signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
    } catch {
      throw new Unavailable('picture storage did not answer');
    }
    await res.body?.cancel().catch(() => undefined);
    if (res.status >= 500) throw new Unavailable(`picture storage answered ${String(res.status)}`);
    if (!res.ok) throw new PictureNotSent(`storage answered ${String(res.status)}`);
    return { pictureId: link.pictureId, sent: true };
  }

  /** Node's `fetch` goes through no proxy, and Hoʻike's own runner has no other way out. */
  private viaProxy(url: string): boolean {
    return this.opts.behindProxy === true && new URL(url).origin !== new URL(this.opts.baseUrl).origin;
  }

  /**
   * Asks where the run's recording goes, and puts it there. A connection that broke, or a 5xx, is tried once more: the same bytes go to the same place. Gives its id. Throws
   * `RecordingNotSent`, or whatever `signal` ended it with: the run goes on without it.
   */
  async sendRecording(lease: { jobId: string; leaseId: string }, { path, bytes, sha256, startedAt }: RecordingFile, signal: AbortSignal): Promise<string> {
    const { status, json } = await this.post('recording', { contract: CONTRACT_VERSION, ...lease, contentType: RECORDING_TYPE, bytes, sha256, startedAt }, signal);
    const parsed = recordingResponseSchema.safeParse(json);
    if (status !== 200 || !parsed.success) throw new RecordingNotSent('refused', `Hoʻike gave no link for it (status ${String(status)})`);
    const { recordingId, url, method, headers } = parsed.data;
    const link = { url, method, headers: withoutLength(headers) };
    const first = await this.putRecording(link, { path, bytes }, signal);
    if (first === undefined) return recordingId;
    if (!first.again || signal.aborted) throw new RecordingNotSent('upload_failed', first.why);
    await delay(UPLOAD_AGAIN_MS, undefined, { signal }).catch(() => undefined);
    const second = signal.aborted ? { why: 'no time was left to try again' } : await this.putRecording(link, { path, bytes }, signal);
    if (second === undefined) return recordingId;
    throw new RecordingNotSent('upload_failed', `${first.why}; tried again: ${second.why}`);
  }

  /** Undefined: it is there. Otherwise why not, and whether trying again may help. */
  private async putRecording(link: { url: string; method: string; headers: Record<string, string> }, file: { path: string; bytes: number }, signal: AbortSignal): Promise<{ why: string; again: boolean } | undefined> {
    let answer: PutAnswer;
    try {
      if (!this.viaProxy(link.url)) answer = await sendFile(link, file, signal);
      else if (this.opts.egressProxy !== undefined) answer = await sendThroughProxy(this.opts.egressProxy, link, file, signal);
      else return { why: 'this runner has no egress proxy to reach storage through', again: false };
    } catch (err) {
      return err instanceof PutFailed ? { why: err.why, again: err.broke } : { why: 'it could not be begun', again: false };
    }
    const { status, code } = answer;
    return status >= 200 && status <= 299 ? undefined : { why: `storage answered ${String(status)}${code !== undefined ? ` ${code}` : ''}`, again: status >= 500 };
  }

  /** Asks whether the session a person made may be kept, before it is. `lost` is an answer here too. */
  async ownSignIn(lease: { jobId: string; leaseId: string }, told: { followed: string[]; sites: string[] }, signal?: AbortSignal): Promise<OwnSignInResponse> {
    const { status, json } = await this.post('own-sign-in', { contract: CONTRACT_VERSION, ...lease, ...told }, signal);
    checkAccess(status, json);
    if (status === 409) return { state: 'lost' };
    if (status >= 500) throw new Unavailable(`status ${String(status)}`);
    const parsed = ownSignInResponseSchema.safeParse(json);
    if (status !== 200 || !parsed.success) throw new RequestRefused(status, codeOf(json));
    return parsed.data;
  }

  /** Asks for the code or a link in the mail to the job's own test account, and waits up to `waitMs`. Only the lease says whose mail that is. `lost` is an answer here too. */
  async inbox(lease: { jobId: string; leaseId: string }, question: Omit<InboxRequest, 'contract' | 'jobId' | 'leaseId'>, signal?: AbortSignal): Promise<InboxResponse> {
    const { status, json } = await this.post('inbox', { contract: CONTRACT_VERSION, ...lease, ...question }, signal, question.waitMs);
    checkAccess(status, json);
    if (status === 409) return { state: 'lost' };
    if (status >= 500) throw new Unavailable(`status ${String(status)}`);
    const parsed = inboxResponseSchema.safeParse(json);
    if (status !== 200 || !parsed.success) throw new RequestRefused(status, codeOf(json));
    return parsed.data;
  }

  /** Asks whether somebody watches the job. Answered at once when that isn't what `watching` says, and otherwise held open. */
  async live(lease: { jobId: string; leaseId: string }, watching: boolean, signal: AbortSignal): Promise<LiveResponse> {
    return this.liveAnswer(await this.post('live', { contract: CONTRACT_VERSION, ...lease, watching }, signal, RUNNER_LIMITS.liveWaitMs));
  }

  /** Sends one picture of the job, or why there is none. Once: one that Hoʻike doesn't take is let go. */
  async frame({ jobId, leaseId }: { jobId: string; leaseId: string }, { seq, at, state, picture }: LiveMessage, signal: AbortSignal): Promise<LiveResponse> {
    const headers = { 'x-hoike-frame-seq': String(seq), 'x-hoike-frame-at': String(Math.round(at)), 'x-hoike-frame-state': state, ...(picture !== undefined ? { 'content-type': FRAME_TYPE } : {}) };
    return this.liveAnswer(await this.send(framePath(jobId, leaseId), headers, picture, signal));
  }

  /** `lost` is an answer here too. One that came too soon is `Unavailable`, as one that didn't get there is. */
  private liveAnswer({ status, json }: { status: number; json: unknown }): LiveResponse {
    checkAccess(status, json);
    if (status === 409) return { state: 'lost', watching: false };
    if (status >= 500 || status === 429) throw new Unavailable(`status ${String(status)}`);
    const parsed = liveResponseSchema.safeParse(json);
    if (status !== 200 || !parsed.success) throw new RequestRefused(status, codeOf(json));
    return parsed.data;
  }

  /** A live session's commands and answers. `lost` is an answer here too. */
  async session(lease: { jobId: string; leaseId: string }, body: { have: string[]; answers: SessionAnswer[]; waitMs: number }, signal?: AbortSignal): Promise<SessionResponse> {
    const { status, json } = await this.post('session', { contract: CONTRACT_VERSION, ...lease, ...body }, signal, body.waitMs);
    checkAccess(status, json);
    if (status === 409) return { state: 'lost', commands: [] };
    if (status >= 500) throw new Unavailable(`status ${String(status)}`);
    const parsed = sessionResponseSchema.safeParse(json);
    if (status !== 200 || !parsed.success) throw new RequestRefused(status, codeOf(json));
    return parsed.data;
  }
}

/** A link's headers as they are sent: whoever sends the body works its length out, and a second one is refused. */
const withoutLength = (headers: Record<string, string>): Record<string, string> => Object.fromEntries(Object.entries(headers).filter(([name]) => name.toLowerCase() !== 'content-length'));

/** Whether a refusal's message names `release`, `updateWait` or `updateProblem`: what a Hoʻike from before them says of a message that has them. */
function namesInfoFields(json: unknown): boolean {
  const m = (json as { message?: unknown } | undefined)?.message;
  return typeof m === 'string' && /\b(release|updateWait|updateProblem)\b/.test(m);
}

function codeOf(json: unknown): string {
  const e = (json as { error?: unknown } | undefined)?.error;
  return typeof e === 'string' ? e.slice(0, 60) : 'unknown';
}
