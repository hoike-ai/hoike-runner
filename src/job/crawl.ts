import type { FinishedEvent, JobEvent, StartedEvent, StepEvent, StepPicture } from '../contract/result.js';
import { CONTRACT_VERSION } from '../contract/version.js';
import type { CaptureLevel } from '../control/types.js';
import type { BrowserDriver } from '../core/driver.js';
import { crawl, type TransitionGraph } from '../crawl/crawler.js';
import { redactText } from '../replay/scrub.js';
import { screenIdFor } from '../screens/screen-id.js';
import { pageOf, pictureOf, type PictureSink } from './journey.js';
import { measureStep, type Measuring } from './measure.js';

// The runner's half of a crawl: it follows links in a browser that is already open and signed in, and says what it found as the contract's events: a
// `step` for each screen it reaches (in the order it found them, with the screen's picture and, for a `review` job, its measurement) and a `finished` with the graph of screens and
// links. It never types, fills or submits, and it has no database and no storage. Hoʻike's half turns the events into screens and rows.

/** What this reads of a job. A contract job of kind `crawl` is one. */
export interface CrawlJob {
  jobId: string;
  capture: CaptureLevel;
  target: {
    product?: { id: string } | undefined;
    /** A link is followed only if its address is on one of these origins. */
    allowedOrigins?: readonly string[] | undefined;
  };
  /** The job ends by itself after this long. Absent: it does not. */
  maxSeconds?: number | undefined;
  work: { role: string; startUrls: readonly string[]; maxStates?: number | undefined; maxDepth?: number | undefined; stopWhenFull: boolean };
}

export interface CrawlJobDeps {
  /** Open, signed in and guarded. The caller closes it. */
  driver: BrowserDriver;
  /** The next screen waits for it, so events arrive in order. A failure ends the job. */
  /**
   * Whoever records the events may answer a step with `{ measurementUsed: false }`: it could not place the screen, so the measurement went nowhere and the next state of the same
   * route is measured again. A recorder that is not in this process answers nothing, and a route is measured once.
   */
  emit(event: JobEvent): Promise<void | { measurementUsed?: boolean }>;
  runner: StartedEvent['runner'];
  /** Absent: no pictures are taken. */
  pictures?: PictureSink;
  /** For a job whose capture is `review`: each screen is measured once. Needs `pictures`. */
  measuring?: Measuring;
  /** Canceled: no further link is tried, and the job ends as canceled. */
  signal?: AbortSignal;
  /** When the job's time began, if that was before this call (opening the browser counts). Default: now. */
  beganAt?: number;
  /** The clock the deadline counts from. */
  now?: () => number;
}

/** Two graphs of two start paths: each state once, each link once. */
export function mergeGraphs(graphs: readonly TransitionGraph[]): TransitionGraph {
  if (graphs.length === 1) return graphs[0]!;
  const nodes = [...new Set(graphs.flatMap((g) => g.nodes))];
  const edges = new Map<string, TransitionGraph['edges'][number]>();
  for (const e of graphs.flatMap((g) => g.edges)) edges.set(JSON.stringify([e.from, e.to, e.via]), e);
  return { nodes, edges: [...edges.values()] };
}

/** Runs the job and emits `started`, a `step` for each screen found, and `finished`, which it also returns. */
export async function runCrawlJob(job: CrawlJob, deps: CrawlJobDeps): Promise<FinishedEvent> {
  const { driver } = deps;
  const { work, target } = job;
  const now = deps.now ?? Date.now;
  const keyed = { contract: CONTRACT_VERSION, jobId: job.jobId } as const;
  const usage: FinishedEvent['usage'] = { browserSeconds: 0, bytesCaptured: 0, bytesUploaded: 0, picturesTaken: 0, picturesKept: 0 };
  const beganAt = now();
  const deadline = job.maxSeconds !== undefined ? (deps.beganAt ?? beganAt) + job.maxSeconds * 1000 : undefined;
  const { stopWhenFull } = work;
  const cap = work.maxStates;
  const allowedOrigins = target.allowedOrigins !== undefined ? [...target.allowedOrigins] : undefined;
  const measure = job.capture === 'review' && deps.pictures !== undefined ? deps.measuring : undefined;

  let found = 0;
  /** Screens already measured: one measurement for each. */
  const measured = new Set<string>();
  /** An event that could not be sent ends the job: the crawler would otherwise carry on and call it evidence. */
  const stop = new AbortController();
  let failure: unknown;
  const canceled = (): boolean => deps.signal?.aborted === true;
  const cancel = (): void => stop.abort();
  deps.signal?.addEventListener('abort', cancel, { once: true });
  if (canceled()) cancel();
  const endCanceled = (): Promise<FinishedEvent> => finish('error', { steps: found, cancelled: true, cancelledAt: found, failed: false, failedSteps: [] });

  const finish = async (status: FinishedEvent['status'], summary: FinishedEvent['summary'], graph?: TransitionGraph): Promise<FinishedEvent> => {
    const at = now();
    const event: FinishedEvent = { ...keyed, type: 'finished', at, status, summary, ...(graph !== undefined ? { graph } : {}), usage: { ...usage, browserSeconds: (at - beganAt) / 1000 } };
    await deps.emit(event);
    return event;
  };

  const viewport = await driver.viewport?.().catch((): undefined => undefined);
  await deps.emit({
    ...keyed, type: 'started', at: now(), runner: deps.runner, browser: {},
    ...(viewport !== undefined ? { viewport: { width: viewport.width, height: viewport.height, deviceScaleFactor: viewport.deviceScaleFactor } } : {}),
  });

  try {
    const graphs: TransitionGraph[] = [];
    const reached = new Set<string>();
    for (const url of work.startUrls) {
      if (canceled()) break;
      // The cap is the crawl's, not each start path's.
      if (stopWhenFull && cap !== undefined && reached.size >= cap) break;
      graphs.push(await crawl(driver, {
        startUrl: url,
        ...(allowedOrigins !== undefined ? { allowedOrigins } : {}),
        ...(cap !== undefined ? { maxStates: stopWhenFull ? cap - reached.size : cap } : {}),
        ...(work.maxDepth !== undefined ? { maxDepth: work.maxDepth } : {}),
        ...(stopWhenFull ? { stopWhenFull: true } : {}),
        ...(deadline !== undefined ? { deadline } : {}),
        signal: stop.signal,
        observer: async (snap) => {
          if (stop.signal.aborted) return;
          const step = found++;
          const started = now();
          try {
            const after = pageOf(snap);
            // The picture first, then the measurement, which scrolls the page.
            let picture: StepPicture | undefined;
            if (deps.pictures) picture = await pictureOf(deps.pictures, driver, snap, step, true, usage);
            const id = target.product !== undefined ? screenIdFor(target.product.id, after.route, work.role) : after.route;
            let measurement: StepEvent['measurement'];
            if (measure !== undefined && !measured.has(id)) {
              measured.add(id);
              measurement = await measureStep(measure, { driver, snapshot: snap, step, pictures: deps.pictures! });
            }
            const judged = now();
            const answer = await deps.emit({
              ...keyed, type: 'step', step, status: 'pass', action: `Found ${after.route}`, after, diffs: [], checks: [], screenChecks: [], writes: [],
              times: { started, judged, ended: judged },
              ...(picture !== undefined ? { picture } : {}),
              ...(measurement !== undefined ? { measurement } : {}),
            });
            if (measurement !== undefined && answer !== undefined && answer.measurementUsed === false) measured.delete(id);
          } catch (err) {
            failure = err;
            stop.abort();
            throw err;
          }
        },
      }));
      for (const sig of graphs[graphs.length - 1]!.nodes) reached.add(sig);
    }
    if (failure !== undefined) throw failure;
    if (canceled()) return await endCanceled();
    return await finish('passed', { steps: found }, mergeGraphs(graphs));
  } catch (err) {
    // An event that could not be sent cannot be told of either: the caller sees it.
    if (failure !== undefined) throw failure;
    if (canceled()) return endCanceled();
    return finish('error', { steps: found, error: 'start_failed', reason: redact(err) });
  } finally {
    deps.signal?.removeEventListener('abort', cancel);
  }
}

const redact = (err: unknown): string => redactText(err instanceof Error ? err.message : String(err), 400);
