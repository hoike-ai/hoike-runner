import { createHash } from 'node:crypto';
import { abstractRoute } from '../abstraction/route-pattern.js';
import type { JourneyWork } from '../contract/job.js';
import { MAX_REFUSED_LISTED, MAX_WRITES_LISTED, type FinishedEvent, type JobEvent, type StartedEvent, type StepEvent, type StepPicture, type Written } from '../contract/result.js';
import { writePolicyOf, type ContractWriteMode, type RequestRules } from '../contract/safety.js';
import { CONTRACT_VERSION } from '../contract/version.js';
import type { CaptureLevel, JourneyStep, StepStage, WriteMode } from '../control/types.js';
import type { A11ySnapshot, BrowserDriver, ScreenshotImage } from '../core/driver.js';
import type { WritePolicy } from '../core/write-policy.js';
import { entriesAt, place, wordsOf, type ProductMap } from '../map/index.js';
import { InvariantRegistry, hasUrlInvariant } from '../core/invariants.js';
import { registerStructuralInvariants } from '../core/structural-invariants.js';
import type { Diff } from '../core/types.js';
import { parseTarget } from '../medium/browser/target-ref.js';
import { hideTypedText, redactText, scrubAddress, scrubUrl, type MapWords, type StepObservation } from '../replay/scrub.js';
import type { ReplayLogEntry } from '../replay/types.js';
import { checkScreen, type ScreenCheckConfig } from '../screens/checker.js';
import { describeAction } from '../screens/step-resolver.js';
import { describeConditionClause } from '../steps/describe-condition.js';
import { createStepEngine, evaluateStory } from '../steps/engine.js';
import { stepBudgetMs } from '../steps/execute-step.js';
import { isAllowedUrl } from '../net/origin.js';
import { pathOfUrl } from '../steps/util.js';
import { classifyWrites } from '../steps/write-guard.js';
import { ranKeysOf } from '../steps/ran.js';
import { pageLost } from '../steps/plain-error.js';
import { nearestSavePoint, openSavePoint } from '../steps/resume.js';
import { resolveConditionTemplates } from '../steps/templates.js';
import type { CheckOutcome, StepContext, StepEngine, StepOutcome } from '../steps/types.js';
import { fingerprintOf } from '../picture/fingerprint.js';
import type { PictureFingerprint, RefusedAddress } from '../contract/shared.js';
import { PictureKeeper, pendingOf, type PictureSink, type Taken } from '../picture/keeper.js';
import { takePicture } from './picture.js';
import { measureStep, type Measuring } from './measure.js';

// The runner's half of a journey run: it drives a job's steps in a browser that is already open and signed in, and says what it saw as the
// contract's events. It has no database and no storage, and it decides nothing about what counts. Hoʻike's half turns the events into rows.

/**
 * What this reads of a job. A contract job of kind `journey` or `sweep` is one. Hoʻike's in-process runs (the fixture product, and the adapter whose rules are still functions)
 * cannot fill in every field of the contract, so what may be missing there is optional here.
 */
export interface JourneyJob {
  jobId: string;
  /** `compare` acts and waits, says where it landed and measures the page after every recorded step. It judges nothing. */
  capture: CaptureLevel;
  target: {
    product?: { id: string } | undefined;
    environment?: { id: string } | undefined;
    baseUrl?: string | undefined;
    /** The address of each app, which says whose entries of the map an address is held against. */
    baseUrls?: Readonly<Record<string, string>> | undefined;
    /** Absent: navigation is not held to any origin (the fixture product). */
    allowedOrigins?: readonly string[] | undefined;
  };
  safety: { writes: ContractWriteMode; rules?: RequestRules | undefined };
  /** Says which screen an address is. Absent: the product has none, and no step expects a screen by its address. */
  map?: ProductMap | undefined;
  work: Pick<JourneyWork, 'journeyId' | 'role' | 'steps' | 'story' | 'guards' | 'dialogPolicy' | 'window' | 'templates' | 'checks'> & Partial<Pick<JourneyWork, 'pictures' | 'expects'>>;
}

export type { PictureSink } from '../picture/keeper.js';

/** A recorded step as the review capture sees it, right after the step's picture and before the screen's checks. */
export interface ReviewedStep {
  index: number;
  step: JourneyStep;
  outcome: StepOutcome;
  /** The page the step landed on, as its event will say it. */
  page: NonNullable<StepEvent['after']>;
  /** The screen the job's map says that is, or the one with no address whose checks passed. */
  screenId?: string | undefined;
  /** The story's conditions hold after this step. */
  storyDone: boolean;
}

export interface JourneyJobDeps {
  /** Open, signed in and guarded. The caller closes it. */
  driver: BrowserDriver;
  /** The next step waits for it, so events arrive in order; a failure ends the job. A `stage` alone is sent while its step runs, and one that fails is let go. */
  emit(event: JobEvent): Promise<void>;
  runner: StartedEvent['runner'];
  /** Default: a new one. */
  engine?: StepEngine;
  /** Absent: no pictures are taken. M2: one that matches the last kept picture of its step (`work.pictures`) is not sent here. Without those, and in a review or compare capture, every one is. */
  pictures?: PictureSink;
  /** How a picture is fingerprinted. Default: on this thread. A long-lived server passes one that decodes on a worker thread. */
  fingerprint?: (image: ScreenshotImage, snapshot: A11ySnapshot) => PictureFingerprint | undefined | Promise<PictureFingerprint | undefined>;
  /** Check the screen each step lands on. Absent: not done, as in a `light` or `compare` job. */
  screenChecks?: boolean;
  /** Default: worked out from the job's rules. */
  writePolicy?: WritePolicy;
  /** Was this address refused by the network fence? A write to it never arrived, so it is not listed. */
  refused?: (url: string) => boolean;
  /** What the network fence refused in this job. A run with open writes says it in its summary, so its owner learns that a test site calls a live one. */
  takeRefused?: () => RefusedAddress[];
  /** What the browser was set to. Default: the browser is asked. */
  viewport?: StartedEvent['viewport'];
  /** The clock the `{{gen.date}}` tokens count from. */
  now?: () => Date;
  signal?: AbortSignal;
  /** Told each error of the browser's whose words the events leave out, for this computer's log. It must not throw. */
  heard?: (err: unknown) => void;
  /** In-process only, until the measurements are put in the contract: called for every recorded step of a `review` job, skipped ones too. It must not throw. */
  review?: (step: ReviewedStep) => Promise<void>;
  /**
   * For a job whose capture is `review` or `compare`: each recorded step that lands on a screen is measured, and the step's event carries what was seen (`measurement`) with its screenshots kept
   * through `pictures`. Hoʻike's half judges it. Use this or `review`, not both.
   */
  measuring?: Measuring;
}

type Summary = FinishedEvent['summary'];

/** Runs the job and emits `started`, one `step` for each recorded step as soon as it ends, a `picture` after each step whose picture was pending, and `finished`, which it also returns. A job cancelled before it began only finishes. */
export async function runJourneyJob(job: JourneyJob, deps: JourneyJobDeps): Promise<FinishedEvent> {
  const { driver, signal } = deps;
  const { work, target } = job;
  const { steps, story, guards } = work;
  const keyed = { contract: CONTRACT_VERSION, jobId: job.jobId } as const;
  const total = steps.length;
  const usage: FinishedEvent['usage'] = { browserSeconds: 0, bytesCaptured: 0, bytesUploaded: 0, picturesTaken: 0, picturesKept: 0 };
  const beganAt = Date.now();
  const everyPicture = job.capture === 'review' || job.capture === 'compare' || work.pictures === undefined;
  const keeper = deps.pictures && new PictureKeeper(work.pictures ?? [], deps.pictures, usage, everyPicture);
  const sayPicture = (step: number, picture: StepPicture): Promise<void> => deps.emit({ ...keyed, type: 'picture', at: Date.now(), step, picture });
  const stages = stageSender((step, stage, at) => deps.emit({ ...keyed, type: 'stage', at, step, stage }));
  /** A step's result goes out before anything is done about a picture, its own or the one before. */
  const emitStep = async (event: StepEvent, taken?: Taken): Promise<void> => {
    stages.stop();
    await deps.emit(event);
    await keeper?.stepEnded(event.status === 'fail', taken, sayPicture);
  };
  /** Open writes only: what the app got, and any other origin. */
  const written: Written[] = [];
  const finish = async (status: FinishedEvent['status'], summary: Summary): Promise<FinishedEvent> => {
    await keeper?.runEnded(sayPicture);
    const at = Date.now();
    const refused = job.safety.writes === 'open' ? (deps.takeRefused?.() ?? []).slice(0, MAX_REFUSED_LISTED) : [];
    const listed = job.safety.writes !== 'open' ? {} : { ...(refused.length > 0 ? { refused } : {}), writes: written.slice(0, MAX_WRITES_LISTED), ...(written.length > MAX_WRITES_LISTED ? { moreWrites: written.length - MAX_WRITES_LISTED } : {}) };
    const event: FinishedEvent = { ...keyed, type: 'finished', at, status, summary: { ...summary, ...listed }, usage: { ...usage, browserSeconds: (at - beganAt) / 1000 } };
    await deps.emit(event);
    return event;
  };
  if (signal?.aborted) return finish('error', { steps: total, cancelled: true, cancelledAt: 0, failed: false, failedSteps: [] });

  const viewport = deps.viewport ?? await driver.viewport?.().catch((): undefined => undefined);

  const engine = deps.engine ?? createStepEngine();
  // `review` is `full` and more: everything `full` does, and the review capture.
  const full = job.capture !== 'light';
  const judged = job.capture !== 'compare';
  const writePolicy = deps.writePolicy ?? (job.safety.rules !== undefined ? writePolicyOf(job.safety.rules, job.safety.writes) : undefined);
  // To the step engine, open writes are scoped ones whose list is everything on the target (`writePolicyOf` in mode `open`): each is allowed, and each is in its step's event.
  const writes: WriteMode = job.safety.writes === 'open' ? 'scoped' : job.safety.writes;
  if (job.safety.writes === 'open' && writePolicy === undefined) return finish('error', { steps: total, error: 'writes_not_allowed', reason: 'This journey changes data, and there are no rules here to judge its writes by.' });
  const allowedOrigins = target.allowedOrigins !== undefined ? [...target.allowedOrigins] : undefined;
  const at = { ...(target.baseUrl !== undefined ? { baseUrl: target.baseUrl } : {}), ...(allowedOrigins !== undefined ? { allowedOrigins } : {}) };
  const invariants = deps.screenChecks === true && full && judged ? standardInvariants() : undefined;

  const screens = screensOf(job, judged);
  const { window } = work;
  const only = 'only' in window ? window.only : undefined;
  const { from, to } = 'only' in window ? { from: undefined, to: undefined } : window;
  /** The first step that is recorded; everything before it is replayed without a record. */
  const recordFrom = only ?? from ?? 0;
  const last = only ?? Math.min(to ?? total - 1, total - 1);
  const range = { ...(only !== undefined ? { scope: { stepIndex: only } } : {}), ...(from !== undefined ? { fromStep: from } : {}), ...(to !== undefined ? { toStep: to } : {}) };

  const failedSteps: number[] = [];
  const skippedSteps: number[] = [];
  /** Steps with a screen check that could not be done, and the first reason. */
  const ranSteps = new Set<string>();
  let ended: string | undefined;
  let brokenAt: { step: number; reason: string } | undefined;
  const templates = { gen:{ tag: work.templates.tag, now: deps.now ?? (() => new Date()) } };
  const ctxFor = (step: JourneyStep): StepContext => ({
    driver, templates, writes, capture: full ? 'full' : 'light', ranSteps, deadline: Date.now() + stepBudgetMs(step, guards), ...at,
    ...(writePolicy !== undefined ? { writePolicy } : {}),
    ...(signal !== undefined ? { signal } : {}),
    ...(deps.heard !== undefined ? { heard: deps.heard } : {}),
    ...(guards !== undefined ? { guards } : {}),
    ...(work.dialogPolicy !== undefined ? { dialogPolicy: work.dialogPolicy } : {}), // the journey's default answer to a native dialog
  });
  /** What a step sent, and what the browser sent since the last look that no step's record has (a request that came late, or from another tab). */
  const listWrites = async (i: number, outcome: StepOutcome): Promise<void> => {
    if (job.safety.writes !== 'open') return;
    const sent = outcome.writes.filter((w) => w.blocked !== true).map((w) => ({ step: i, method: w.method, path: w.path, ...(w.status !== undefined ? { status: w.status } : {}) }));
    written.push(...sent);
    const left = sent.map((w) => `${w.method} ${w.path}`);
    const seen = await driver.readNetwork?.({ clear: true, limit: 500, everyTab: true }).catch((): undefined => undefined);
    for (const r of seen?.requests ?? []) {
      if (/^(GET|HEAD|OPTIONS)$/i.test(r.method) || !/^https?:/i.test(r.url)) continue;
      const own = allowedOrigins === undefined || isAllowedUrl(r.url, allowedOrigins);
      if (!own && deps.refused?.(r.url) === true) continue;
      const w = { method: r.method.toUpperCase(), path: scrubUrl(pathOfUrl(r.url)) };
      if (!own) {
        written.push({ step: i, method: w.method, host: new URL(r.url).host, path: w.path, ...(r.status !== undefined ? { status: r.status } : {}) });
        continue;
      }
      const known = left.indexOf(`${w.method} ${w.path}`);
      if (known >= 0) left.splice(known, 1);
      else written.push({ step: i, ...w, ...(r.status !== undefined ? { status: r.status } : {}) });
    }
  };
  const progressOf = (outcome: StepOutcome): ReturnType<typeof evaluateStory> | undefined => (story !== undefined && story.doneWhen.length > 0
    ? evaluateStory(story, outcome.after, { ...(outcome.observation ? { observation: outcome.observation } : {}), ranSteps, templates })
    : undefined);

  await deps.emit({
    ...keyed, type: 'started', at: Date.now(), runner: deps.runner, browser: {},
    ...(viewport !== undefined ? { viewport: { width: viewport.width, height: viewport.height, deviceScaleFactor: viewport.deviceScaleFactor } } : {}),
  });

  // Resume: start from the nearest save point before the first recorded step, else from step 0.
  let startAt = 0;
  if (recordFrom > 0) {
    const sp = nearestSavePoint(steps, recordFrom - 1);
    if (sp) {
      const opened = await openSavePoint(driver, sp.savePoint, { ...at, templates, ...(deps.heard !== undefined ? { heard: deps.heard } : {}) });
      if (!opened.ok) return finish('error', { steps: total, ...range, error: opened.error, savePointAt: sp.index, reason: opened.message });
      startAt = sp.index + 1;
      for (let k = 0; k <= sp.index; k++) { const id = steps[k]!.id; if (id !== undefined) ranSteps.add(id); }
    }
  }

  for (let i = startAt; i <= last; i++) {
    // Cooperative cancel: stop before the next step; what was sent so far stays. The caller closes the browser.
    if (signal?.aborted) return finish('error', { steps: total, cancelled: true, cancelledAt: i, failed: failedSteps.length > 0, failedSteps, ...range });
    const step = steps[i]!;
    const asRun = judged ? step : unjudged(step);
    if (i < recordFrom) {
      const failure = await replayStep(engine, asRun, ctxFor(step), (o) => listWrites(i, o), (o) => screens.landing(i, o).wrong?.message);
      if (failure !== undefined) return finish('error', { steps: total, ...range, replayFailedAt: i, reason: failure });
      continue;
    }

    const action = describeAction(step);
    driver.takeCommandLog?.(); // what came before this step (sign-in, replayed steps) is not its log
    const started = Date.now();
    let outcome: StepOutcome;
    /** The step did what it does, and the wait after it is over. */
    let settled = false;
    const onStage = (stage: StepStage): void => { settled ||= stage === 'page_settled'; stages.reached(i, stage); };
    try {
      outcome = await engine.execute(asRun, { ...ctxFor(step), ...(judged ? { onStage } : {}) });
    } catch (err) {
      // No usable page: the run ends here, and this and every later step fails without a page.
      deps.heard?.(err);
      ended = pageLost(err);
      failedSteps.push(i);
      for (let j = i; j <= last; j++) {
        const now = Date.now();
        await emitStep({
          ...keyed, type: 'step', step: j, ...(steps[j]!.id !== undefined ? { stepId: steps[j]!.id } : {}), status: 'fail', reason: ended, action: describeAction(steps[j]!),
          eventKind: steps[j]!.event.kind, event: steps[j]!.event,
          diffs: [{ kind: 'ui-mismatch', expected: 'a usable page', actual: ended, message: `no usable page: ${ended}` }],
          checks: [], screenChecks: [], writes: [], times: { started: j === i ? started : now, judged: now, ended: now },
        });
      }
      break;
    }
    // The step's own checks were judged inside the engine; the screen's are judged below.
    const judgedAt = Date.now();
    await listWrites(i, outcome);
    if (outcome.status !== 'skipped') for (const k of ranKeysOf(step.id, outcome)) ranSteps.add(k);

    const post = outcome.after.snapshot;
    const event = outcome.event ?? step.event;
    const after = pageOf(post);
    const common = {
      ...keyed, type: 'step', step: i, ...(step.id !== undefined ? { stepId: step.id } : {}), ...(outcome.reason !== undefined ? { reason: outcome.reason } : {}), action,
      eventKind: event.kind, event, before: pageOf(outcome.before.snapshot), after, ...(outcome.observation ? { observation: reported(outcome.observation) } : {}), writes: outcome.writes,
      ...(outcome.nativeDialogs ? { nativeDialogs: outcome.nativeDialogs } : {}),
      ...(outcome.warnings ? { warnings: outcome.warnings } : {}),
      ...(outcome.guardsSkipped ? { guardsSkipped: outcome.guardsSkipped } : {}),
      ...(outcome.matched ? { matched: outcome.matched } : {}),
    } as const;

    // A step skipped by its `when` passes with a reason: nothing was done, so there is nothing to picture or check.
    if (outcome.status === 'skipped') {
      if (job.capture === 'review') await deps.review?.({ index: i, step, outcome, page: after, storyDone: false });
      skippedSteps.push(i);
      const log = full ? driver.takeCommandLog?.() : undefined;
      await emitStep({ ...common, status: 'skipped', diffs: [], checks: [], screenChecks: [], times: { started, judged: judgedAt, ended: Date.now() }, ...(log ? { log } : {}) });
      continue;
    }

    const { address, screenId, wrong } = screens.landing(i, outcome);
    // On the screen it expects; one that expects none has only its own checks to say that it is where it should be.
    if (settled && (screens.expectsAddress(i) ? wrong === undefined : outcome.status === 'pass')) onStage('screen_confirmed');
    const visits: StepEvent['visits'] = [{ at: judgedAt, address, sig: post.sig, elements: after.elements, links: [] }];

    const captureAt = Date.now();
    let picture: StepEvent['picture'];
    // Taken now, and decided once the step's result is sent.
    let taken: Taken | undefined;
    // A compare capture has its own pictures of every page, and keeps only one of these: where its path broke.
    if (deps.pictures && (judged || outcome.status === 'fail')) {
      // Light capture reads boxes only when something failed on an element the step can point to.
      const found = judged && (outcome.diffs.some((d) => d.element !== undefined) || outcome.checks.some((c) => c.status === 'fail' && c.element !== undefined));
      const got = await takeOnly(driver, post, i, full || found, usage, everyPicture ? () => undefined : deps.fingerprint);
      if (!('kept' in got)) taken = got;
      picture = 'kept' in got ? got : pendingOf(got);
    }
    if (job.capture === 'review') await deps.review?.({ index: i, step, outcome, page: after, screenId, storyDone: progressOf(outcome)?.done ?? false });
    // The measurement scrolls the page, so it comes after the picture and before the screen's checks.
    // Where a compare capture's path broke there is no page to lay beside the other build's.
    const measured = job.capture === 'review' || (!judged && outcome.status !== 'fail');
    const measurement = measured && deps.measuring && deps.pictures
      ? await measureStep(deps.measuring, {
        driver, snapshot: post, step: i, pictures: deps.pictures,
        ...(writePolicy !== undefined ? { judgeWrites: (o) => classifyWrites(o, writes, writePolicy, { before: post.url, after: post.url }).writes } : {}),
      })
      : undefined;
    const captureMs = deps.pictures || (job.capture === 'review' && (deps.review || measurement)) ? Date.now() - captureAt : undefined;

    const diffs: Diff[] = [...outcome.diffs, ...(wrong !== undefined ? [wrong] : [])];
    const screenChecks = invariants !== undefined ? checkScreen(invariants, post, screens.checksOn(screenId)) : [];
    const screenChecked = screenChecks.length > 0 ? Date.now() : undefined;

    // The step's own checks and the guards that failed or warned, then the story at the journey's last step.
    const checks: CheckOutcome[] = [...outcome.checks];
    let checked: number | undefined;
    const progress = judged && i === total - 1 ? progressOf(outcome) : undefined;
    if (progress !== undefined) {
      checks.push({
        id: 'story:done', kind: 'story', status: progress.done ? 'pass' : 'fail',
        label: `The story is done: ${story!.doneWhen.map((c) => { try { return describeConditionClause(resolveConditionTemplates(c, templates)); } catch { return describeConditionClause(c); } }).join('; ')}`,
        expected: 'every done condition holds', actual: progress.done ? 'all hold' : `not yet: ${progress.unmet.join('; ')}`,
      });
      checked = Date.now();
    }

    const ok = diffs.length === 0 && !screenChecks.some((c) => c.status === 'fail') && !checks.some((c) => c.status === 'fail');
    if (!ok && judged) failedSteps.push(i);
    const log = full ? driver.takeCommandLog?.() : undefined;
    const sensitive = outcome.checks.some((c) => c.id === 'guard:sensitive-field');
    const selector = selectorOf(step);
    const actionError = actionErrorOf(outcome);
    const { actMs, waitMs, readyMs } = outcome.timing;
    await emitStep({
      ...common, status: ok ? 'pass' : 'fail', visits, diffs, checks, screenChecks,
      ...(outcome.target !== undefined ? { target: outcome.target } : {}),
      ...(selector !== undefined ? { selector } : {}),
      ...(actionError !== undefined ? { actionError } : {}),
      times: { started, judged: judgedAt, ...(screenChecked !== undefined ? { screenChecked } : {}), ...(checked !== undefined ? { checked } : {}), ended: Date.now() },
      timing: { actMs, waitMs, ...(readyMs !== undefined ? { readyMs } : {}), ...(captureMs !== undefined ? { captureMs } : {}) },
      ...(log ? { log: sensitive ? log.map((e: ReplayLogEntry) => ({ ...e, args: hideTypedText(e.args) })) : log } : {}),
      ...(picture !== undefined ? { picture } : {}),
      ...(measurement !== undefined ? { measurement } : {}),
    }, taken);
    // The path is broken: what was reached has been seen, and no later screen of it can be trusted.
    if (!ok && !judged) {
      brokenAt = { step: i, reason: redactText(outcome.reason ?? 'the step failed', 500) };
      break;
    }
    // The next step was written for the screen this one should have reached. On another it could act on the wrong thing.
    if (wrong !== undefined || screens.isMissing(i, ok)) break;
  }

  if (!judged) {
    // No result and no failure either way. A run that could not finish its path is an error, with where it stopped; no usable page is one too.
    return finish(brokenAt !== undefined || ended !== undefined ? 'error' : 'passed', {
      steps: total, failed: false, failedSteps: [],
      ...(brokenAt !== undefined ? { brokenAtStep: brokenAt.step, reason: brokenAt.reason } : {}),
      ...(ended !== undefined ? { ended } : {}),
      ...(to !== undefined ? { toStep: to } : {}),
    });
  }
  const failed = failedSteps.length > 0;
  const replayed = only ?? from;
  return finish(failed ? 'failed' : 'passed', {
    steps: total, failed, failedSteps, ...range,
    ...(replayed !== undefined ? { replayed } : {}),
    ...(ended !== undefined ? { ended } : {}),
    ...(skippedSteps.length > 0 ? { skippedSteps } : {}),
  });
}

/**
 * Sends the stages of the step that runs, in order and one at a time, without the step waiting for them. `stop`: the step is over and its own event says
 * more, so those not sent yet are dropped. The one on its way may arrive after the step, where it changes nothing.
 */
function stageSender(send: (step: number, stage: StepStage, at: number) => Promise<void>): { reached(step: number, stage: StepStage): void; stop(): void } {
  let waiting: Array<Parameters<typeof send>> = [];
  let sending: Promise<void> | undefined;
  const run = async (): Promise<void> => {
    for (let next = waiting.shift(); next !== undefined; next = waiting.shift()) await send(...next).catch(() => undefined);
    sending = undefined;
  };
  return {
    reached(step, stage) { waiting.push([step, stage, Date.now()]); sending ??= run(); },
    stop() { waiting = []; },
  };
}

const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err));

function standardInvariants(): InvariantRegistry {
  const reg = new InvariantRegistry();
  reg.register(hasUrlInvariant);
  registerStructuralInvariants(reg);
  return reg;
}

/** A page as an event says it: the address scrubbed, its route worked out before that, and no field's value. */
export const pageOf = (s: A11ySnapshot): NonNullable<StepEvent['after']> => ({
  url: scrubUrl(s.url), route: abstractRoute(s.url), sig: s.sig,
  elements: s.elements.map((e) => ({ role: e.role, ...(e.name !== undefined ? { name: e.name } : {}), ...(e.region !== undefined ? { region: e.region } : {}) })),
});

/** The page a session's browser is on, as a visit. `words`: the map's own (`wordsOf`), which are no secrets. */
export const visitTo = (s: A11ySnapshot, at: number, words?: MapWords): NonNullable<StepEvent['visits']>[number] =>
  ({ at, address: scrubAddress(s.url, words), sig: s.sig, elements: pageOf(s).elements, links: [] });

/** What the browser saw, without what the engine only reads for itself. */
export const reported = (o: StepObservation): NonNullable<StepEvent['observation']> => ({
  console: o.console, network: o.network, ...(o.info ? { info: o.info } : {}), ...(o.client ? { client: o.client } : {}), ...(o.startedMs !== undefined ? { startedMs: o.startedMs } : {}),
});

/** Where a step ended: the page's address as a visit says it, the screen that is, and the difference when the step expects another. */
interface Landing { address: string; screenId?: string | undefined; wrong?: Diff | undefined }

/** What the job says of screens. `judged`: false for a run that only looks, which expects none. */
function screensOf(job: JourneyJob, judged: boolean) {
  const { map, target, work } = job;
  const words = map !== undefined ? wordsOf(map.entries) : undefined;
  const expects = new Map((judged ? work.expects ?? [] : []).map((e) => [e.step, e]));
  const set = new Map(work.checks.map((c) => [c.screenId, c]));
  const nameOf = (id: string): string => { const name = set.get(id)?.name; return name !== undefined ? `“${name}”` : id; };
  return {
    landing(step: number, { status, after }: StepOutcome): Landing {
      const address = scrubAddress(after.snapshot.url, words);
      const expected = expects.get(step);
      if (expected?.adHoc === true && status === 'pass') return { address, screenId: expected.screenId };
      const at = map !== undefined ? place(entriesAt(map.entries, target.baseUrls ?? {}, address), address) : undefined;
      const screenId = at?.placed === true ? at.screenId : undefined;
      if (expected === undefined || expected.adHoc === true || expected.screenId === screenId || status === 'skipped') return { address, screenId };
      const landed = screenId !== undefined ? nameOf(screenId) : `${address}, which is on no screen of the map`;
      return {
        address, screenId,
        wrong: {
          kind: 'ui-mismatch', expected: set.get(expected.screenId)?.name ?? expected.screenId, actual: screenId !== undefined ? set.get(screenId)?.name ?? screenId : address,
          message: `expected the screen ${nameOf(expected.screenId)}, landed on ${landed}`,
        },
      };
    },
    /** Does the step expect a screen that its address shows? */
    expectsAddress: (step: number): boolean => { const e = expects.get(step); return e !== undefined && e.adHoc !== true; },
    /** Does the step expect a screen with no address, and did its own checks not show it? */
    isMissing: (step: number, ok: boolean): boolean => !ok && expects.get(step)?.adHoc === true,
    /** A screen the job does not name has nothing set up. */
    checksOn(screenId: string | undefined): ScreenCheckConfig {
      const c = screenId !== undefined ? set.get(screenId) : undefined;
      return { ...(c?.navHasNames ? { navHasNames: { names: c.navHasNames } } : {}), ...(c?.formHasControls ? { formHasControls: { roles: c.formHasControls } } : {}) };
    },
  };
}

/** Takes a picture and keeps it at once, whatever is on it: a crawl's. */
export async function pictureOf(sink: PictureSink, driver: BrowserDriver, snapshot: A11ySnapshot, step: number, boxes: boolean, usage: FinishedEvent['usage']): Promise<StepPicture> {
  const taken = await takePicture(driver, snapshot, { boxes });
  if ('error' in taken) return { kept: 'none', reason: taken.error };
  const { image } = taken;
  const bytes = image.bytes.byteLength;
  usage.picturesTaken++;
  usage.bytesCaptured += bytes;
  const sha256 = createHash('sha256').update(image.bytes).digest('hex');
  let pictureId: string;
  try {
    pictureId = await sink.keep({ step, image, sha256 });
  } catch (err) {
    return { kept: 'none', reason: messageOf(err) };
  }
  usage.picturesKept++;
  usage.bytesUploaded += bytes;
  return {
    kept: 'uploaded', pictureId, sha256, bytes, why: 'always_kept',
    ...(image.width !== undefined && image.height !== undefined ? { image: { width: image.width, height: image.height } } : {}),
    ...(taken.boxes ? { viewport: taken.boxes.viewport, boxes: taken.boxes.byIdentity, ...(taken.boxes.hidden.length > 0 ? { hidden: taken.boxes.hidden } : {}) } : {}),
  };
}

/** Takes the picture and works out its fingerprint, and keeps nothing: the keeper decides once the step's verdict is known. */
async function takeOnly(driver: BrowserDriver, snapshot: A11ySnapshot, step: number, boxes: boolean, usage: FinishedEvent['usage'], fingerprint: NonNullable<JourneyJobDeps['fingerprint']> = fingerprintOf): Promise<Taken | StepPicture> {
  const got = await takePicture(driver, snapshot, { boxes });
  if ('error' in got) return { kept: 'none', reason: got.error };
  usage.picturesTaken++;
  usage.bytesCaptured += got.image.bytes.byteLength;
  return { step, image: got.image, boxes: got.boxes, fingerprint: await fingerprint(got.image, snapshot) };
}

/**
 * A step as a compare capture runs it: what it does and what it waits for, without its checks or the guards that judge the page. The guards that say
 * the action did not happen, and the write and secret guards, stay.
 */
function unjudged(step: JourneyStep): JourneyStep {
  const { checks: _checks, ...rest } = step;
  return { ...rest, guards: { ...step.guards, 'console-error': 'off', 'failed-request': 'off', layout: 'off' } };
}

/** The selector a step was targeted by (its `selector`, or a CSS or `sel:` target), or undefined for a step targeted by role and name. */
function selectorOf(step: JourneyStep): StepEvent['selector'] {
  if (step.selector !== undefined) {
    const { by, value, name } = step.selector;
    return by === 'ref' ? undefined : { by, value, ...(name !== undefined ? { name } : {}) };
  }
  const ref = step.event.target?.ref;
  if (step.targetName !== undefined || ref === undefined || ref.startsWith('@')) return undefined;
  const t = parseTarget(ref);
  return { by: t.kind, value: t.value, ...(t.name !== undefined ? { name: t.name } : {}) };
}

/** Why the action itself was not performed: the executor's own diff, or a guard that refuses before acting. */
function actionErrorOf(outcome: StepOutcome): string | undefined {
  const refused = outcome.checks.find((c) => c.status === 'fail' && (c.id === 'guard:sensitive-field' || c.id === 'guard:option'));
  return outcome.diffs[0]?.message ?? (refused !== undefined ? refused.actual ?? refused.label : undefined);
}

/**
 * Replays one earlier step: the same engine, guards and rules as a recorded step, with nothing said of it. Returns why it failed, or undefined when the browser is now where
 * the step leaves it. A replay that cannot reach the state means no verdict on the recorded steps is trustworthy, so the caller ends the run in error instead.
 */
async function replayStep(engine: StepEngine, step: JourneyStep, ctx: StepContext, listWrites: (o: StepOutcome) => Promise<void>, landedWrong: (o: StepOutcome) => string | undefined): Promise<string | undefined> {
  try {
    const outcome = await engine.execute(step, ctx);
    await listWrites(outcome);
    if (outcome.status !== 'fail') return landedWrong(outcome);
    // A dispatch error reads as the error itself, as it always has.
    return (outcome.reason ?? 'the step failed').replace(/^step could not be performed: /, '');
  } catch (err) {
    ctx.heard?.(err);
    return pageLost(err);
  }
}
