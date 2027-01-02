import type { FinishedEvent, JobEvent, StartedEvent, StepEvent, StepPicture } from '../contract/result.js';
import type { SignIn } from '../contract/sign-in.js';
import { CONTRACT_VERSION } from '../contract/version.js';
import type { CaptureLevel } from '../control/types.js';
import type { BrowserDriver } from '../core/driver.js';
import { crawl, type CrawledPage } from '../crawl/crawler.js';
import { budgetsOf } from '../crawl/frontier.js';
import { MAX_SKIPPED_TEXT } from '../crawl/skipped.js';
import { wordsOf, type ProductMap } from '../map/index.js';
import { sentElsewhere } from '../net/refused-address.js';
import { scrubAddress } from '../replay/scrub.js';
import { OutsideEnvironmentError } from '../screens/origin-guard.js';
import { browserStopped } from '../session/stopped.js';
import { pageOf } from './journey.js';
import { keepPicture, takeCounted, type PictureSink } from './picture.js';
import { lookAt, type LookReport } from '../look/report.js';
import { measureStep, type Measuring } from './measure.js';

// The runner's half of a crawl: it follows links in a browser that is already open and signed in, and says what it found as the contract's events: a `step` for each page it
// reaches, with the visit (address, look, elements, links), the page's picture and, for a `review` job, its measurement; and a `finished` with the places it did not go on from.
// It names no screen: Hoʻike places each address with the product's map. It never types, fills or submits, and it has no database and no storage.

/** The most links of one page that a visit lists (`contract/result.ts`). */
const MAX_LINKS = 5000;

/** What this reads of a job. A contract job of kind `crawl` is one. */
export interface CrawlJob {
  jobId: string;
  capture: CaptureLevel;
  target: {
    product?: { id: string } | undefined;
    /** The address of each app, which says whose entries of the map an address is held against. */
    baseUrls?: Readonly<Record<string, string>> | undefined;
    /** A link is followed only if its address is on one of these origins. */
    allowedOrigins?: readonly string[] | undefined;
  };
  /** Only shares out the pages it may open, and keeps the map's own words in the addresses. Absent: the product has none. */
  map?: ProductMap | undefined;
  /** How the browser was signed in. Absent: as the role, unless it is a visitor's. */
  signIn?: Pick<SignIn, 'how'> | undefined;
  /** The job ends by itself after this long. Absent: it does not. */
  maxSeconds?: number | undefined;
  /** `maxStates`: the most pages. The crawl always stops there, whatever `stopWhenFull` says: each page is opened once, so there is nothing to go on for. */
  work: { role: string; startUrls: readonly string[]; maxStates?: number | undefined; maxDepth?: number | undefined; stopWhenFull: boolean };
}

export interface CrawlJobDeps {
  /** Open, signed in and guarded. The caller closes it. */
  driver: BrowserDriver;
  /**
   * The next page waits for it. A failure ends the job. Steps are numbered in the order their pages were found; one whose page has links with no address is sent once those
   * were clicked, so it may come after later ones.
   *
   * Whoever records the events may answer a step with `{ measurementUsed: false }`: it could not place the page, so the measurement went nowhere and the next page of the same
   * budget is measured again. A recorder that is not in this process answers nothing, and one page of each is measured.
   */
  emit(event: JobEvent): Promise<void | { measurementUsed?: boolean }>;
  runner: StartedEvent['runner'];
  /** Absent: no pictures are taken. */
  pictures?: PictureSink;
  /** For a job whose capture is `review`: one page of each entry of the map (or shape of address) is measured. Needs `pictures`. */
  measuring?: Measuring;
  /** Canceled: no further page is opened, and the job ends as canceled. */
  signal?: AbortSignal;
  /** Why the browser could not go on, in words for a person. Default: said of the first start address. */
  stopped?: (err: unknown) => string;
  /** When the job's time began, if that was before this call (opening the browser counts). Default: now. */
  beganAt?: number;
  /** The clock the deadline counts from. */
  now?: () => number;
}

/** What was taken of a page while the browser was on it. */
interface Seen { started: number; judged: number; picture?: StepEvent['picture']; measurement?: StepEvent['measurement']; look?: LookReport }

/** Runs the job and emits `started`, a `step` for each page found, and `finished`, which it also returns. */
export async function runCrawlJob(job: CrawlJob, deps: CrawlJobDeps): Promise<FinishedEvent> {
  const { driver } = deps;
  const { work, target } = job;
  const now = deps.now ?? Date.now;
  const keyed = { contract: CONTRACT_VERSION, jobId: job.jobId } as const;
  const usage: FinishedEvent['usage'] = { browserSeconds: 0, bytesCaptured: 0, bytesUploaded: 0, picturesTaken: 0, picturesKept: 0, bytesRecorded: 0 };
  const beganAt = now();
  const deadline = job.maxSeconds !== undefined ? (deps.beganAt ?? beganAt) + job.maxSeconds * 1000 : undefined;
  const measure = job.capture === 'review' && deps.pictures !== undefined ? deps.measuring : undefined;
  const words = job.map !== undefined ? wordsOf(job.map.entries) : undefined;
  const shown = (address: string): string => scrubAddress(address, words);
  const canceled = (): boolean => deps.signal?.aborted === true;

  const stopped = (err: unknown): string => browserStopped(err, { phase: 'run', since: beganAt, address: work.startUrls[0] }).message;

  let found = 0;
  const seen = new Map<number, Seen>();
  /** The budgets that a page was measured for. */
  const measured = new Set<string>();
  /** An event that could not be sent ends the job, and nothing more is sent. */
  let failure: { error: unknown } | undefined;
  const send = async (event: JobEvent): Promise<void | { measurementUsed?: boolean }> => {
    try {
      return await deps.emit(event);
    } catch (error) {
      failure = { error };
      throw error;
    }
  };

  const finish = async (status: FinishedEvent['status'], summary: FinishedEvent['summary'], what: Pick<FinishedEvent, 'skipped'> = {}): Promise<FinishedEvent> => {
    const at = now();
    const event: FinishedEvent = { ...keyed, type: 'finished', at, status, summary, ...what, usage: { ...usage, browserSeconds: (at - beganAt) / 1000 } };
    await send(event);
    return event;
  };
  const endCanceled = (): Promise<FinishedEvent> => finish('error', { steps: found, cancelled: true, cancelledAt: found, failed: false, failedSteps: [] });

  const look = async (page: CrawledPage): Promise<void> => {
    const { order: step, snapshot } = page;
    found++;
    const started = now();
    // The picture first, then the measurement, which scrolls the page.
    let picture: StepEvent['picture'];
    if (deps.pictures !== undefined) {
      const taken = await takeCounted(driver, snapshot, true, usage);
      picture = 'kept' in taken ? taken : await keepPicture(deps.pictures, step, taken, usage);
    }
    const looked = picture?.kept === 'stored' ? await lookAt(driver) : {};
    let measurement: StepEvent['measurement'];
    if (measure !== undefined && !measured.has(page.budget)) {
      measured.add(page.budget);
      measurement = await measureStep(measure, { driver, snapshot, step, pictures: deps.pictures! });
    }
    seen.set(step, { started, judged: now(), ...looked, ...(picture !== undefined ? { picture } : {}), ...(measurement !== undefined ? { measurement } : {}) });
  };

  const report = async (page: CrawledPage): Promise<void> => {
    const { order: step, snapshot, links } = page;
    const what = seen.get(step);
    if (what === undefined || failure !== undefined) return;
    seen.delete(step);
    const { started, judged, picture, measurement, look: looked } = what;
    const after = pageOf(snapshot);
    const address = shown(snapshot.url);
    const answer = await send({
      ...keyed, type: 'step', step, status: 'pass', action: `Found ${address}`, after,
      visits: [{ at: started, address, sig: snapshot.sig, elements: after.elements, links: links.slice(0, MAX_LINKS).map(({ to, element }) => ({ to: shown(to), element })), ...(looked !== undefined ? { look: looked } : {}) }],
      diffs: [], checks: [], screenChecks: [], writes: [], times: { started, judged, ended: judged },
      ...(picture !== undefined ? { picture } : {}),
      ...(measurement !== undefined ? { measurement } : {}),
    });
    if (measurement !== undefined && answer !== undefined && answer.measurementUsed === false) measured.delete(page.budget);
  };

  const viewport = await driver.viewport?.().catch((): undefined => undefined);
  await send({
    ...keyed, type: 'started', at: now(), runner: deps.runner, browser: {},
    ...(viewport !== undefined ? { viewport: { width: viewport.width, height: viewport.height, deviceScaleFactor: viewport.deviceScaleFactor } } : {}),
  });
  if (canceled()) return endCanceled();

  try {
    const { skipped, ended, signedOutAt } = await crawl(driver, {
      startUrls: work.startUrls, budgetOf: budgetsOf(job.map, target.baseUrls), now, onPage: look, onDone: report,
      signedIn: job.signIn !== undefined ? job.signIn.how !== 'visitor' : work.role !== 'anonymous',
      ...(target.allowedOrigins !== undefined ? { allowedOrigins: [...target.allowedOrigins] } : {}),
      ...(work.maxStates !== undefined ? { maxPages: work.maxStates } : {}),
      ...(work.maxDepth !== undefined ? { maxDepth: work.maxDepth } : {}),
      ...(deadline !== undefined ? { deadline } : {}),
      ...(deps.signal !== undefined ? { signal: deps.signal } : {}),
    });
    if (canceled()) return await endCanceled();
    const what = skipped.length > 0 ? { skipped: skipped.map((s) => ({ ...s, address: shown(s.address), ...(s.link !== undefined ? { link: s.link.slice(0, MAX_SKIPPED_TEXT) } : {}) })) } : {};
    const summary = { steps: found, ...(ended !== undefined ? { ended } : {}) };
    if (signedOutAt === undefined) return await finish('passed', summary, what);
    return await finish('error', { ...summary, error: 'session_lost', reason: `The role was signed out during the crawl: ${shown(signedOutAt)} and the start page asked to sign in. The crawl stopped there.` }, what);
  } catch (err) {
    // An event that could not be sent cannot be told of either: the caller sees it.
    if (failure !== undefined) throw failure.error;
    if (canceled()) return endCanceled();
    return finish('error', { steps: found, error: 'start_failed', reason: err instanceof OutsideEnvironmentError ? sentElsewhere(err.url) : (deps.stopped ?? stopped)(err) });
  }
}
