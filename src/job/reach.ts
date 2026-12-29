import type { JobOf } from '../contract/job.js';
import type { FinishedEvent, JobEvent, ReachResult, StartedEvent } from '../contract/result.js';
import type { RefusedAddress } from '../contract/shared.js';
import { CONTRACT_VERSION } from '../contract/version.js';
import type { BrowserDriver } from '../core/driver.js';
import { PageUnsettledError } from '../medium/browser/settle.js';
import { isLoginWall } from '../net/login-wall.js';
import { isAllowedUrl } from '../net/origin.js';
import { sentElsewhere } from '../net/refused-address.js';
import { scrubAddress } from '../replay/scrub.js';
import { browserStopped, ranOutOfTime, type Load } from '../session/stopped.js';

// A `reach` job: opens the environment's address as a visitor and says whether it got there, and if not, why, in words for a person. It clicks nothing and keeps no picture.

export type ReachJob = Pick<JobOf<'reach'>, 'jobId' | 'target'>;

export interface ReachJobDeps {
  /** Started and guarded, on a blank page. The caller closes it. */
  driver: BrowserDriver;
  emit(event: JobEvent): Promise<unknown>;
  runner: StartedEvent['runner'];
  signal?: AbortSignal;
  /** What the runner's network refused since the last call. */
  takeRefused?: () => RefusedAddress[];
  /** What the runner's network still waits for (`NetworkFence.waiting`). */
  waiting?: () => Array<{ address: string; ms: number }>;
  /** How busy this computer is. A seam for tests. */
  load?: (() => Load) | undefined;
  /** Told the browser's own error, for this computer's log. */
  heard?: (err: unknown) => void;
}

/** The page's own answer: 0 when the browser can't say. */
const STATUS = `(function () { var n = performance.getEntriesByType('navigation')[0]; return n && n.responseStatus ? n.responseStatus : 0; })()`;

async function look(job: ReachJob, deps: ReachJobDeps): Promise<ReachResult> {
  const { driver } = deps;
  const { origin } = new URL(job.target.baseUrl);
  const silent = (): ReachResult => {
    const refused = deps.takeRefused?.().find((r) => r.address === origin);
    if (refused !== undefined) return { ok: false, reason: `The runner didn’t open ${origin}: ${refused.why}.`.slice(0, 500) };
    const where = deps.runner.where === 'customer' ? 'on the runner’s computer' : 'from the internet';
    return { ok: false, reason: `Nothing answered at ${origin}. Check that the app is running and that this address opens in a browser ${where}.` };
  };
  const since = Date.now();
  try {
    await driver.open(job.target.baseUrl);
  } catch (err) {
    if (!(err instanceof PageUnsettledError)) deps.heard?.(err);
    // An address that is slow is not one where nothing answers. A page that keeps changing did open: it is read as it is.
    if (ranOutOfTime(err)) {
      return { ok: false, reason: browserStopped(err, { phase: 'open', address: job.target.baseUrl, since, keyType: deps.runner.where === 'hosted' ? 'hosted' : 'customer', waiting: deps.waiting?.(), load: deps.load }).message };
    }
    // The browser's own words can hold the whole address, and say less than these.
    if (!(err instanceof PageUnsettledError)) return silent();
  }
  const { url } = await driver.snapshot();
  if (url === '' || url === 'about:blank' || url.startsWith('chrome-error:')) return silent();
  const address = scrubAddress(url);
  if (isLoginWall(url)) return { ok: false, address, reason: `${origin} is protected by its hosting service, which shows its own sign-in page. Turn the protection off for this address, or set up the environment’s access to it.` };
  if (!isAllowedUrl(url, job.target.allowedOrigins)) return { ok: false, address, reason: sentElsewhere(url) };
  const [status] = await driver.reviewBatch?.([{ kind: 'eval', script: STATUS }]) ?? [];
  if (status?.ok === true && typeof status.value === 'number' && status.value >= 500) {
    // The runner's own proxy answers 502 for an address that did not answer it, so both read the same.
    return { ok: false, address, reason: `${origin} answered with an error (${String(status.value)}). Check that the app is running.` };
  }
  return { ok: true, address };
}

/** Emits `started` and `finished`, which it also returns. */
export async function runReachJob(job: ReachJob, deps: ReachJobDeps): Promise<FinishedEvent> {
  const keyed = { contract: CONTRACT_VERSION, jobId: job.jobId } as const;
  const beganAt = Date.now();
  await deps.emit({ ...keyed, type: 'started', at: beganAt, runner: deps.runner, browser: {} });
  const reach = await look(job, deps);
  const at = Date.now();
  const cancelled = deps.signal?.aborted === true;
  const event: FinishedEvent = {
    ...keyed, type: 'finished', at,
    ...(cancelled ? { status: 'error', summary: { steps: 0, cancelled: true } }
      : { status: reach.ok ? 'passed' : 'failed', summary: { steps: 0, ...(reach.reason !== undefined ? { reason: reach.reason } : {}) }, reach }),
    usage: { browserSeconds: (at - beganAt) / 1000, bytesCaptured: 0, bytesUploaded: 0, picturesTaken: 0, picturesKept: 0 },
  };
  await deps.emit(event);
  return event;
}
