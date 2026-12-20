import {
  CONTRACT_VERSION, claimResponseSchema, eventsResponseSchema, heartbeatResponseSchema, releaseResponseSchema, sessionResponseSchema, signInNamesResponseSchema, uploadResponseSchema,
  type ClaimRequest, type ClaimResponse, type EventsResponse, type HeartbeatResponse, type JobEvent, type ReleaseResponse, type RunnerInfo, type SessionAnswer, type SessionResponse, type SignInNeed,
} from '../contract/index.js';
import type { PictureSink } from '../picture/keeper.js';
import { sendThroughProxy } from './proxy-put.js';

// The runner's side of `/runner/v1`: five POSTs with the key in `Authorization`. It never sends the key anywhere else and never puts it in an error. A picture's bytes go to the
// link Hoʻike gives for them, which is its own credential: it gets no key, and is never in an error either.

/** The key was refused (revoked, or not a runner key). Nothing a retry would change. */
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

/** A picture that is not in storage, and why, in words for whoever reads the run. Nothing a retry would change. */
export class PictureNotSent extends Error {
  constructor(why: string) { super(`the picture could not be sent: ${why}`); this.name = 'PictureNotSent'; }
}
const PICTURE_SECONDS = 20;

export type FetchFn = typeof fetch;

export class RunnerClient {
  private readonly fetch: FetchFn;
  constructor(private readonly opts: { baseUrl: string; key: string; fetch?: FetchFn; /** This runner reaches nothing but Hoʻike except through an egress proxy. */ behindProxy?: boolean; /** The proxy's address: with it, storage uploads go out through it (CONNECT). */ egressProxy?: string; now?: () => number }) { this.fetch = opts.fetch ?? fetch; }

  private async post(path: string, body: unknown, signal?: AbortSignal): Promise<{ status: number; json: unknown }> {
    let res: Response;
    try {
      res = await this.fetch(`${this.opts.baseUrl}/runner/v1/${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${this.opts.key}` },
        body: JSON.stringify(body),
        ...(signal ? { signal } : {}),
      });
    } catch (err) {
      if (signal?.aborted) throw err;
      throw new Unavailable(err instanceof Error ? err.name : 'network error');
    }
    const text = await res.text().catch(() => '');
    let json: unknown;
    try { json = text === '' ? undefined : JSON.parse(text); } catch { json = undefined; }
    return { status: res.status, json };
  }

  /**
   * Until when this runner says nothing of `release` and `updateWait`: a Hoʻike refused a message for naming one of them, so it is from before them. After an hour they are tried
   * again, in case it was updated meanwhile.
   */
  private plainUntil = 0;

  /** Posts a message that says what this runner is: to a Hoʻike from before `release` and `updateWait`, without them. */
  private async postInfo(path: string, body: { runner: RunnerInfo } & Record<string, unknown>, signal?: AbortSignal): Promise<{ status: number; json: unknown }> {
    const { release: _r, updateWait: _w, ...plain } = body.runner;
    const extra = body.runner.release !== undefined || body.runner.updateWait !== undefined;
    const plainNow = (this.opts.now ?? Date.now)() < this.plainUntil;
    if (plainNow || !extra) return this.post(path, { contract: CONTRACT_VERSION, ...body, runner: plainNow ? plain : body.runner }, signal);
    const first = await this.post(path, { contract: CONTRACT_VERSION, ...body }, signal);
    // Only a refusal of those very fields says the Hoʻike is from before them: any other is answered as it is.
    if (first.status !== 400 || codeOf(first.json) !== 'invalid_request' || !namesInfoFields(first.json)) return first;
    this.plainUntil = (this.opts.now ?? Date.now)() + 60 * 60_000;
    return this.post(path, { contract: CONTRACT_VERSION, ...body, runner: plain }, signal);
  }

  async claim(req: Omit<ClaimRequest, 'contract'>, signal?: AbortSignal): Promise<ClaimResponse> {
    const { status, json } = await this.postInfo('claim', req, signal);
    if (status === 401 || status === 403) throw new KeyRefused(status);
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
    if (status === 401 || status === 403) throw new KeyRefused(status);
    if (status === 404) return {};
    if (status >= 500) throw new Unavailable(`status ${String(status)}`);
    const parsed = releaseResponseSchema.safeParse(json);
    if (status !== 200 || !parsed.success) throw new RequestRefused(status, codeOf(json));
    return parsed.data;
  }

  /** The secrets the roles this key may sign in as need, by name. A Hoʻike from before it answers 404: then none are known. */
  async signInNames(): Promise<SignInNeed[]> {
    const { status, json } = await this.post('sign-in-names', { contract: CONTRACT_VERSION });
    if (status === 401 || status === 403) throw new KeyRefused(status);
    if (status === 404) return [];
    const parsed = signInNamesResponseSchema.safeParse(json);
    if (status !== 200 || !parsed.success) throw new RequestRefused(status, codeOf(json));
    return parsed.data.roles;
  }

  async heartbeat(jobs: Array<{ jobId: string; leaseId: string }>): Promise<HeartbeatResponse> {
    const { status, json } = await this.post('heartbeat', { contract: CONTRACT_VERSION, jobs });
    if (status === 401 || status === 403) throw new KeyRefused(status);
    if (status >= 500) throw new Unavailable(`status ${String(status)}`);
    const parsed = heartbeatResponseSchema.safeParse(json);
    if (status !== 200 || !parsed.success) throw new RequestRefused(status, codeOf(json));
    return parsed.data;
  }

  /** `lost` comes back as an answer, not an error: a 409 means the lease is gone. */
  async events(lease: { jobId: string; leaseId: string }, events: JobEvent[]): Promise<EventsResponse> {
    const { status, json } = await this.post('events', { contract: CONTRACT_VERSION, ...lease, events });
    if (status === 401 || status === 403) throw new KeyRefused(status);
    if (status === 409) return { accepted: 0, repeated: 0, state: 'lost' };
    if (status >= 500) throw new Unavailable(`status ${String(status)}`);
    const parsed = eventsResponseSchema.safeParse(json);
    if (status !== 200 || !parsed.success) throw new RequestRefused(status, codeOf(json));
    return parsed.data;
  }

  /** Asks for a link and puts the picture there. Gives the picture's id, which a step's event names; Hoʻike then checks that it is really there. */
  async sendPicture(lease: { jobId: string; leaseId: string }, { step, image, sha256 }: Parameters<PictureSink['keep']>[0], signal?: AbortSignal): Promise<string> {
    const { contentType, bytes } = image;
    const { status, json } = await this.post('uploads', { contract: CONTRACT_VERSION, ...lease, files: [{ ref: 'picture', step, contentType, bytes: bytes.byteLength, sha256 }] }, signal);
    if (status >= 500 && status !== 501) throw new Unavailable(`status ${String(status)}`);
    if (status !== 200) throw new PictureNotSent(`Hoʻike gave no link for it (${codeOf(json)}, ${String(status)})`);
    const parsed = uploadResponseSchema.safeParse(json);
    const link = parsed.success ? parsed.data.uploads[0] : undefined;
    if (link === undefined) throw new PictureNotSent('Hoʻike’s answer could not be read');
    // Node's `fetch` goes through no proxy, and Hoʻike's own runner has no other way out.
    const viaProxy = this.opts.behindProxy === true && new URL(link.url).origin !== new URL(this.opts.baseUrl).origin;
    if (viaProxy && this.opts.egressProxy === undefined) throw new PictureNotSent('this runner can’t reach picture storage through its egress proxy yet');
    // `fetch` works the length out itself, and refuses a second one.
    const headers = Object.fromEntries(Object.entries(link.headers).filter(([name]) => name.toLowerCase() !== 'content-length'));
    const timeout = AbortSignal.timeout(PICTURE_SECONDS * 1000);
    if (viaProxy) {
      let status: number;
      try {
        status = await sendThroughProxy(this.opts.egressProxy!, { url: link.url, method: link.method, headers }, bytes, signal ? AbortSignal.any([signal, timeout]) : timeout);
      } catch {
        throw new Unavailable('picture storage did not answer');
      }
      if (status >= 500) throw new Unavailable(`picture storage answered ${String(status)}`);
      if (status < 200 || status > 299) throw new PictureNotSent(`storage answered ${String(status)}`);
      return link.pictureId;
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
    return link.pictureId;
  }

  /** A live session's commands and answers. `lost` is an answer here too. */
  async session(lease: { jobId: string; leaseId: string }, body: { have: string[]; answers: SessionAnswer[]; waitMs: number }, signal?: AbortSignal): Promise<SessionResponse> {
    const { status, json } = await this.post('session', { contract: CONTRACT_VERSION, ...lease, ...body }, signal);
    if (status === 401 || status === 403) throw new KeyRefused(status);
    if (status === 409) return { state: 'lost', commands: [] };
    if (status >= 500) throw new Unavailable(`status ${String(status)}`);
    const parsed = sessionResponseSchema.safeParse(json);
    if (status !== 200 || !parsed.success) throw new RequestRefused(status, codeOf(json));
    return parsed.data;
  }
}

/** Whether a refusal's message names `release` or `updateWait`: what a Hoʻike from before them says of a message that has them. */
function namesInfoFields(json: unknown): boolean {
  const m = (json as { message?: unknown } | undefined)?.message;
  return typeof m === 'string' && /\b(release|updateWait)\b/.test(m);
}

function codeOf(json: unknown): string {
  const e = (json as { error?: unknown } | undefined)?.error;
  return typeof e === 'string' ? e.slice(0, 60) : 'unknown';
}
