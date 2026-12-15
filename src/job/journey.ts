import { createHash } from 'node:crypto';
import { abstractRoute } from '../abstraction/route-pattern.js';
import type { JourneyWork } from '../contract/job.js';
import { MAX_REFUSED_LISTED, MAX_WRITES_LISTED, type FinishedEvent, type JobEvent, type StartedEvent, type StepEvent, type StepPicture, type Written } from '../contract/result.js';
import { writePolicyOf, type ContractWriteMode, type RequestRules } from '../contract/safety.js';
import { CONTRACT_VERSION } from '../contract/version.js';
import type { CaptureLevel, JourneyStep, WriteMode } from '../control/types.js';
import type { A11ySnapshot, BrowserDriver, ScreenshotImage } from '../core/driver.js';
import type { ClassifiedRequest, WritePolicy } from '../core/fixtures.js';
import { InvariantRegistry, hasUrlInvariant } from '../core/invariants.js';
import type { RowStore } from '../core/oracle.js';
import { registerStructuralInvariants } from '../core/structural-invariants.js';
import type { Diff } from '../core/types.js';
import { parseTarget } from '../medium/browser/target-ref.js';
import { hideTypedText, redactText, scrubUrl, type StepObservation } from '../replay/scrub.js';
import type { ReplayLogEntry } from '../replay/types.js';
import { ScreenChecker, checkNotDone, type CheckResult } from '../screens/checker.js';
import { screenIdFor } from '../screens/screen-id.js';
import { describeAction } from '../screens/step-resolver.js';
import { describeConditionClause } from '../steps/describe-condition.js';
import { createStepEngine, evaluateStory } from '../steps/engine.js';
import { stepBudgetMs } from '../steps/execute-step.js';
import { isAllowedUrl } from '../net/origin.js';
import { pathOfUrl } from '../steps/util.js';
import { classifyWrites } from '../steps/write-guard.js';
import { ranKeysOf } from '../steps/ran.js';
import { nearestSavePoint, openSavePoint } from '../steps/resume.js';
import { resolveConditionTemplates } from '../steps/templates.js';
import type { CheckOutcome, StepContext, StepEngine, StepOutcome } from '../steps/types.js';
import { fingerprintOf } from '../picture/fingerprint.js';
import type { PictureFingerprint, RefusedAddress } from '../contract/shared.js';
import { PictureKeeper, pictureScopeOf, type PictureKeepPolicy, type PictureSink, type Taken } from '../picture/keeper.js';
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
  /** `recheck` acts and waits and says where it landed. It judges nothing. */
  capture: CaptureLevel;
  target: {
    /** Absent: no screens library, so a step cannot say which screen it landed on. */
    product?: { id: string } | undefined;
    environment?: { id: string } | undefined;
    baseUrl?: string | undefined;
    /** Absent: navigation is not held to any origin (the fixture product). */
    allowedOrigins?: readonly string[] | undefined;
  };
  safety: { writes: ContractWriteMode; rules?: RequestRules | undefined };
  work: Pick<JourneyWork, 'journeyId' | 'role' | 'steps' | 'story' | 'guards' | 'dialogPolicy' | 'window' | 'templates' | 'checks'> & Partial<Pick<JourneyWork, 'pictures' | 'pictureMode'>>;
}

export type { PictureSink } from '../picture/keeper.js';

/** A recorded step as the review capture sees it, right after the step's picture and before the screen's checks (which may move the page). */
export interface ReviewedStep {
  index: number;
  step: JourneyStep;
  outcome: StepOutcome;
  /** The page the step landed on, as its event will say it. */
  page: NonNullable<StepEvent['after']>;
  /** The story's conditions hold after this step. */
  storyDone: boolean;
}

export interface JourneyJobDeps {
  /** Open, signed in and guarded. The caller closes it. */
  driver: BrowserDriver;
  /** The next step waits for it, so events arrive in order; a failure ends the job. */
  emit(event: JobEvent): Promise<void>;
  runner: StartedEvent['runner'];
  /** Default: a new one. */
  engine?: StepEngine;
  /** Absent: no pictures are taken. */
  pictures?: PictureSink;
  /**
   * M2: keep only the pictures that matter. Absent, or mode `off`, or a `review` job (which keeps every picture so design review loses nothing): every picture is kept, as before.
   * `shadow` keeps every picture too, and each event says what the rule decided. `on` leaves out a picture that matches the last kept one.
   */
  pictureKeep?: PictureKeepPolicy;
  /** How a picture is fingerprinted. Default: on this thread. A long-lived server passes one that decodes on a worker thread. */
  fingerprint?: (image: ScreenshotImage, snapshot: A11ySnapshot) => PictureFingerprint | undefined | Promise<PictureFingerprint | undefined>;
  /**
   * Absent: the screens' checks are not run. `required`: a run with a check that should have run and could not ends in error instead of passing. A runner elsewhere says so,
   * because Hoʻike sent it the checks and reads its pass as theirs.
   */
  screenChecks?: { store: RowStore; guard: { canMutate(): boolean }; required?: boolean };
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
  /**
   * A sweep takes one picture of each screen. Default: a screen is seen once this job has landed on it. Hoʻike in-process says when an observation was really stored, so a
   * screen whose observation was not kept is tried again.
   */
  screenSeen?: (route: string) => boolean;
  /** In-process only, until the contract carries them: the writes of every step, replayed ones too, before the next one starts (the ledger of a scoped run). */
  onWrites?: (writes: ClassifiedRequest[], urlAfter: string) => Promise<void>;
  /** An earlier step is being replayed to reach the first recorded one. */
  onReplay?: (step: number) => void;
  /** In-process only, until the measurements are put in the contract: called for every recorded step of a `review` job, skipped ones too. It must not throw. */
  review?: (step: ReviewedStep) => Promise<void>;
  /**
   * For a job whose capture is `review`: each recorded step that lands on a screen is measured, and the step's event carries what was seen (`measurement`) with its screenshots kept
   * through `pictures`. Hoʻike's half judges it. Use this or `review`, not both.
   */
  measuring?: Measuring;
}

type Summary = FinishedEvent['summary'];

/** Runs the job and emits `started`, one `step` for each recorded step, and `finished`, which it also returns. A job cancelled before it began only finishes. */
export async function runJourneyJob(job: JourneyJob, deps: JourneyJobDeps): Promise<FinishedEvent> {
  const { driver, signal } = deps;
  const { work, target } = job;
  const { steps, story, guards } = work;
  const keyed = { contract: CONTRACT_VERSION, jobId: job.jobId } as const;
  const total = steps.length;
  const usage: FinishedEvent['usage'] = { browserSeconds: 0, bytesCaptured: 0, bytesUploaded: 0, picturesTaken: 0, picturesKept: 0 };
  const beganAt = Date.now();
  let keeper: PictureKeeper | undefined;
  // With a keeper, an event waits behind a step whose picture is held for the step after it, so events still arrive in order.
  const emit = (event: JobEvent, held?: Parameters<PictureKeeper['send']>[2]): Promise<void> => (keeper ? keeper.send(event, deps.emit, held) : deps.emit(event));
  /** Open writes only: what the app got, and any other origin. */
  const written: Written[] = [];
  const finish = async (status: FinishedEvent['status'], summary: Summary): Promise<FinishedEvent> => {
    const at = Date.now();
    const refused = job.safety.writes === 'open' ? (deps.takeRefused?.() ?? []).slice(0, MAX_REFUSED_LISTED) : [];
    const listed = job.safety.writes !== 'open' ? {} : { ...(refused.length > 0 ? { refused } : {}), writes: written.slice(0, MAX_WRITES_LISTED), ...(written.length > MAX_WRITES_LISTED ? { moreWrites: written.length - MAX_WRITES_LISTED } : {}) };
    const event: FinishedEvent = { ...keyed, type: 'finished', at, status, summary: { ...summary, ...listed }, usage: { ...usage, browserSeconds: (at - beganAt) / 1000 } };
    await emit(event);
    return event;
  };
  if (signal?.aborted) return finish('error', { steps: total, cancelled: true, cancelledAt: 0, failed: false, failedSteps: [] });

  const viewport = deps.viewport ?? await driver.viewport?.().catch((): undefined => undefined);
  if (deps.pictures && job.capture !== 'review') {
    const policy = deps.pictureKeep ?? (work.pictureMode !== undefined ? { mode: work.pictureMode, last: work.pictures ?? [] } : undefined) ?? await deps.pictures.policy?.({
      journeyId: work.journeyId, scope: pictureScopeOf(steps, viewport),
      ...(target.product !== undefined ? { productId: target.product.id } : {}), ...(target.environment !== undefined ? { envId: target.environment.id } : {}),
    }).catch((): undefined => undefined);
    if (policy !== undefined && policy.mode !== 'off') keeper = new PictureKeeper(policy, deps.pictures, usage);
  }

  const engine = deps.engine ?? createStepEngine();
  // `review` is `full` and more: everything `full` does, and the review capture.
  const full = job.capture !== 'light';
  const judged = job.capture !== 'recheck';
  const writePolicy = deps.writePolicy ?? (job.safety.rules !== undefined ? writePolicyOf(job.safety.rules, job.safety.writes) : undefined);
  // To the step engine, open writes are scoped ones whose list is everything on the target (`writePolicyOf` in mode `open`): each is allowed, and each is in its step's event.
  const writes: WriteMode = job.safety.writes === 'open' ? 'scoped' : job.safety.writes;
  if (job.safety.writes === 'open' && writePolicy === undefined) return finish('error', { steps: total, error: 'writes_not_allowed', reason: 'This journey changes data, and there are no rules here to judge its writes by.' });
  const allowedOrigins = target.allowedOrigins !== undefined ? [...target.allowedOrigins] : undefined;
  const at = { ...(target.baseUrl !== undefined ? { baseUrl: target.baseUrl } : {}), ...(allowedOrigins !== undefined ? { allowedOrigins } : {}) };
  const checker = deps.screenChecks && full && judged
    ? new ScreenChecker({
        driver, store: deps.screenChecks.store, guard: deps.screenChecks.guard, invariants: standardInvariants(), ...at,
        ...(target.environment !== undefined ? { envId: target.environment.id } : {}),
        ...(writes === 'scoped' ? { scopedWrites: true } : {}),
      })
    : undefined;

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
  const unchecked: number[] = [];
  let whyUnchecked = '';
  const ranSteps = new Set<string>();
  const seenRoutes = new Set<string>();
  const screenSeen = deps.screenSeen ?? ((route: string): boolean => seenRoutes.has(route));
  let ended: string | undefined;
  let brokenAt: { step: number; reason: string } | undefined;
  const templates = { fixture: work.templates.fixture, gen: { tag: work.templates.tag, now: deps.now ?? (() => new Date()) } };
  const ctxFor = (step: JourneyStep): StepContext => ({
    driver, templates, writes, capture: full ? 'full' : 'light', ranSteps, deadline: Date.now() + stepBudgetMs(step, guards), ...at,
    ...(writePolicy !== undefined ? { writePolicy } : {}),
    ...(signal !== undefined ? { signal } : {}),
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
  const noteWrites = async (i: number, outcome: StepOutcome): Promise<void> => {
    await listWrites(i, outcome);
    if (!deps.onWrites) return;
    try {
      await deps.onWrites(outcome.writes, outcome.after.url);
    } catch (err) {
      console.error('runs: could not record a step\'s writes (continuing):', messageOf(err));
    }
  };
  const progressOf = (outcome: StepOutcome): ReturnType<typeof evaluateStory> | undefined => (story !== undefined && story.doneWhen.length > 0
    ? evaluateStory(story, outcome.after, { ...(outcome.observation ? { observation: outcome.observation } : {}), ranSteps, templates })
    : undefined);

  await emit({
    ...keyed, type: 'started', at: Date.now(), runner: deps.runner, browser: {},
    ...(viewport !== undefined ? { viewport: { width: viewport.width, height: viewport.height, deviceScaleFactor: viewport.deviceScaleFactor } } : {}),
  });

  // Resume: start from the nearest save point before the first recorded step, else from step 0.
  let startAt = 0;
  if (recordFrom > 0) {
    const sp = nearestSavePoint(steps, recordFrom - 1);
    if (sp) {
      const opened = await openSavePoint(driver, sp.savePoint, { ...at, templates });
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
      deps.onReplay?.(i);
      const failure = await replayStep(engine, asRun, ctxFor(step), (o) => noteWrites(i, o));
      if (failure !== undefined) return finish('error', { steps: total, ...range, replayFailedAt: i, reason: failure });
      continue;
    }

    const action = describeAction(step);
    driver.takeCommandLog?.(); // what came before this step (sign-in, replayed steps) is not its log
    const started = Date.now();
    let outcome: StepOutcome;
    try {
      outcome = await engine.execute(asRun, ctxFor(step));
    } catch (err) {
      // No usable page: the run ends here, and this and every later step fails without a page.
      ended = messageOf(err);
      failedSteps.push(i);
      for (let j = i; j <= last; j++) {
        const now = Date.now();
        await emit({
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
    await noteWrites(i, outcome);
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
      await emit({ ...common, status: 'skipped', diffs: [], checks: [], screenChecks: [], times: { started, judged: judgedAt, ended: Date.now() }, ...(log ? { log } : {}) });
      continue;
    }

    const captureAt = Date.now();
    let picture: StepPicture | undefined;
    // With a keeper the picture is taken now and decided once the step's verdict is known.
    let taken: Taken | undefined;
    // A sweep keeps one picture of each screen, and one of where its path broke.
    if (deps.pictures && (judged || !screenSeen(after.route) || outcome.status === 'fail')) {
      // Light capture reads boxes only when something failed on an element the step can point to.
      const found = judged && (outcome.diffs.some((d) => d.element !== undefined) || outcome.checks.some((c) => c.status === 'fail' && c.element !== undefined));
      if (keeper) {
        const got = await takeOnly(driver, post, i, full || found, usage, deps.fingerprint);
        if ('kept' in got) picture = got;
        else taken = got;
      } else picture = await pictureOf(deps.pictures, driver, post, i, full || found, usage);
    }
    seenRoutes.add(after.route);
    if (job.capture === 'review') await deps.review?.({ index: i, step, outcome, page: after, storyDone: progressOf(outcome)?.done ?? false });
    // The measurement scrolls the page, so it comes after the picture and before the screen's checks.
    const measurement = job.capture === 'review' && deps.measuring && deps.pictures
      ? await measureStep(deps.measuring, {
        driver, snapshot: post, step: i, pictures: deps.pictures,
        ...(writePolicy !== undefined ? { judgeWrites: (o) => classifyWrites(o, writes, writePolicy, { before: post.url, after: post.url }).writes } : {}),
      })
      : undefined;
    const captureMs = deps.pictures || (job.capture === 'review' && (deps.review || measurement)) ? Date.now() - captureAt : undefined;

    const diffs: Diff[] = [...outcome.diffs];
    if (judged && step.expectedSig !== undefined && step.expectedSig !== post.sig) {
      diffs.push({ kind: 'ui-mismatch', expected: step.expectedSig, actual: post.sig, message: `expected sig '${step.expectedSig}', observed '${post.sig}'` });
    }
    // The id is a pure function of the address, so no library is asked.
    const landedOn = target.product !== undefined ? screenIdFor(target.product.id, after.route, work.role) : undefined;
    if (judged && step.expectedScreenId !== undefined && step.expectedScreenId !== landedOn) {
      diffs.push({
        kind: 'ui-mismatch', expected: step.expectedScreenId, actual: landedOn ?? 'unknown screen',
        message: `expected screen '${step.expectedScreenId}', landed on '${landedOn ?? 'an unknown screen'}'`,
      });
    }

    let screenChecks: CheckResult[] = [];
    if (checker) {
      try {
        screenChecks = await checker.check(checksOn(work, after.route, post));
        const not = screenChecks.find(checkNotDone);
        if (not !== undefined && unchecked.push(i) === 1) whyUnchecked = `“${not.description}” ${not.reason ?? ''}`;
      } catch (err) {
        if (unchecked.push(i) === 1) whyUnchecked = messageOf(err);
        console.error('screens: checks failed to run (continuing):', messageOf(err));
      }
    }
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
    let held: Parameters<PictureKeeper['send']>[2];
    if (taken !== undefined && keeper) {
      const settled = await keeper.settle(taken, !ok);
      if ('held' in settled) held = settled.held;
      else picture = settled.picture;
    }
    const log = full ? driver.takeCommandLog?.() : undefined;
    const sensitive = outcome.checks.some((c) => c.id === 'guard:sensitive-field');
    const selector = selectorOf(step);
    const actionError = actionErrorOf(outcome);
    const { actMs, waitMs, readyMs } = outcome.timing;
    await emit({
      ...common, status: ok ? 'pass' : 'fail', diffs, checks, screenChecks,
      ...(outcome.target !== undefined ? { target: outcome.target } : {}),
      ...(selector !== undefined ? { selector } : {}),
      ...(actionError !== undefined ? { actionError } : {}),
      times: { started, judged: judgedAt, ...(screenChecked !== undefined ? { screenChecked } : {}), ...(checked !== undefined ? { checked } : {}), ended: Date.now() },
      timing: { actMs, waitMs, ...(readyMs !== undefined ? { readyMs } : {}), ...(captureMs !== undefined ? { captureMs } : {}) },
      ...(log ? { log: sensitive ? log.map((e: ReplayLogEntry) => ({ ...e, args: hideTypedText(e.args) })) : log } : {}),
      ...(picture !== undefined ? { picture } : {}),
      ...(measurement !== undefined ? { measurement } : {}),
    }, held);
    // The path is broken: what was reached has been seen, and no later screen of it can be trusted.
    if (!ok && !judged) {
      brokenAt = { step: i, reason: redactText(outcome.reason ?? 'the step failed', 500) };
      break;
    }
  }

  if (!judged) {
    // No result and no failure either way. A run that could not finish its path is an error, with where it stopped; no usable page is one too.
    return finish(brokenAt !== undefined || ended !== undefined ? 'error' : 'passed', {
      steps: total, recheck: true, failed: false, failedSteps: [],
      ...(brokenAt !== undefined ? { brokenAtStep: brokenAt.step, reason: brokenAt.reason } : {}),
      ...(ended !== undefined ? { ended } : {}),
      ...(to !== undefined ? { toStep: to } : {}),
    });
  }
  const failed = failedSteps.length > 0;
  const replayed = only ?? from;
  if (!failed && unchecked.length > 0 && deps.screenChecks?.required === true) {
    return finish('error', {
      steps: total, failed, failedSteps, ...range, error: 'checks_not_done',
      reason: redactText(`No step failed, but a check of the screen at step ${String(unchecked[0]! + 1)} could not be done: ${whyUnchecked}`, 500),
    });
  }
  return finish(failed ? 'failed' : 'passed', {
    steps: total, failed, failedSteps, ...range,
    ...(replayed !== undefined ? { replayed } : {}),
    ...(ended !== undefined ? { ended } : {}),
    ...(skippedSteps.length > 0 ? { skippedSteps } : {}),
  });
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

/** What the browser saw, without what the engine only reads for itself. */
export const reported = (o: StepObservation): NonNullable<StepEvent['observation']> => ({
  console: o.console, network: o.network, ...(o.info ? { info: o.info } : {}), ...(o.client ? { client: o.client } : {}), ...(o.startedMs !== undefined ? { startedMs: o.startedMs } : {}),
});

/** The checks the job carries for the screen a step landed on. A screen the job does not name gets the standard ones. */
function checksOn(work: JourneyJob['work'], route: string, snapshot: A11ySnapshot): Parameters<ScreenChecker['check']>[0] {
  const set = work.checks.find((c) => c.route === route && c.role === work.role);
  return {
    snapshot,
    screen: {
      routePattern: route, role: work.role,
      checkConfig: { ...(set?.navHasNames ? { navHasNames: { names: set.navHasNames } } : {}), ...(set?.formHasControls ? { formHasControls: { roles: set.formHasControls } } : {}) },
    },
    tests: set?.tests ?? [],
  };
}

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
 * A step as a sweep runs it: what it does and what it waits for, without its checks or the guards that judge the page. The guards that say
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
async function replayStep(engine: StepEngine, step: JourneyStep, ctx: StepContext, noteWrites: (o: StepOutcome) => Promise<void>): Promise<string | undefined> {
  try {
    const outcome = await engine.execute(step, ctx);
    await noteWrites(outcome);
    if (outcome.status !== 'fail') return undefined;
    // A dispatch error reads as the error itself, as it always has.
    return (outcome.reason ?? 'the step failed').replace(/^step could not be performed: /, '');
  } catch (err) {
    return messageOf(err);
  }
}
