import { z } from 'zod';
import type { ClassifiedRequest } from '../core/write-policy.js';
import type { Diff, DiffCandidate } from '../core/types.js';
import type { NativeDialogRecord } from '../control/types.js';
import { GUARD_NAMES, NATIVE_DIALOG_TYPES, SELECTOR_KINDS, STEP_STAGES } from '../control/types.js';
import type { CrawlVia } from '../crawl/crawler.js';
import { MAX_SKIPPED, MAX_SKIPPED_TEXT, SKIP_REASONS, type Skipped } from '../crawl/skipped.js';
import { MAX_ADDRESS, type BrowserClient, type StepObservation } from '../replay/scrub.js';
import { LOOK_LIMITS } from '../look/probe.js';
import { LOOK_CHECKS, LOOK_OUTCOMES, LOOK_REASONS, LOOK_STATUSES, type LookProblem, type LookReport, type LookResult } from '../look/report.js';
import type { ReplayConsole, ReplayLogEntry, ReplayRequest } from '../replay/types.js';
import type { ResolvedTarget } from '../screens/identity.js';
import type { CheckOutcome, GuardSkip, MatchedBranch } from '../steps/types.js';
import { CAPTURE_GAP_CODES, type CaptureGap } from '../review/measure/capture-gaps.js';
import type { CaptureElement, CaptureTimings } from '../review/contracts/capture.js';
import type { ReviewDevice } from '../review/contracts/device.js';
import { parseBundleResult, type BundleResult } from '../review/measure/result.js';
import { COMPARE_LIMITS, REVIEW_SEGMENTS, layoutSchema } from './compare.js';
import { countSchema, idSchema, objectOf, originSchema, sha256Schema, timeSchema, type SchemaOf } from './parts.js';
import { box, engineEvent, landmark, refusedAddress, sizeSchema } from './shared.js';
import { MAX_OWN_SITES } from './sign-in.js';
import { CONTRACT_VERSION } from './version.js';

// The result: `started`, one `step` for each step, and `finished`; before that, of a journey that is filmed, `recording`; while a journey's step runs, a `stage` for each stage it reaches; and after it, a `picture` for its picture. The runner reports what it saw; Hoʻike decides what counts. Every object is
// strict, so what must never leave the customer's network (request and response bodies, cookies, storage, a field's value, a script's output) has no place to go: an event that
// carries one is refused, not trimmed. Text is scrubbed BEFORE an event is made.

const candidateFields = { role: z.string(), name: z.string().optional(), region: z.array(landmark).optional(), ordinal: z.number().int().optional(), identity: z.string() };
const diff = objectOf<Diff>()({
  kind: z.enum(['count', 'shape', 'event-missing', 'ui-mismatch', 'invariant-failed']),
  table: z.string().optional(),
  expected: z.unknown(),
  actual: z.unknown(),
  message: z.string(),
  candidates: z.array(objectOf<DiffCandidate>()(candidateFields)).optional(),
  element: z.string().optional(),
});

/** An element of a page: what the screens library keeps. Its value (what somebody typed) is not in it. */
export interface PageElement { role: string; name?: string; region?: Array<{ role: string; name?: string }> }
const page = z.object({
  /** Scrubbed. */
  url: z.string(),
  /** The address as a route pattern, worked out before scrubbing, because scrubbing can change it. For people to read: which screen it is, the visits say. */
  route: z.string(),
  sig: z.string(),
  /** In document order. */
  elements: z.array(objectOf<PageElement>()({ role: z.string(), name: z.string().optional(), region: z.array(landmark).optional() })),
}).strict();

/** The step's own checks, its guards, and the story. */
const checkOutcome = objectOf<CheckOutcome>()({
  id: z.string(), kind: z.string(), label: z.string(), status: z.enum(['pass', 'fail', 'not-applicable']),
  expected: z.string().optional(), actual: z.string().optional(), warning: z.boolean().optional(),
  branch: z.object({ index: z.number().int(), of: z.number().int(), label: z.string() }).strict().optional(),
  element: z.string().optional(),
});

/** A check of the screen the step landed on. */
export interface ScreenCheckOutcome {
  checkId: string;
  status: 'pass' | 'fail';
  reason?: string;
  note?: string;
  description: string;
  diffs: Diff[];
  element?: string;
}
const screenCheck = objectOf<ScreenCheckOutcome>()({
  checkId: z.string(), status: z.enum(['pass', 'fail']), reason: z.string().optional(), note: z.string().optional(),
  description: z.string(), diffs: z.array(diff), element: z.string().optional(),
});

const client = objectOf<BrowserClient>()({ browser: z.object({ name: z.string(), version: z.string() }).strict().optional(), agentBrowser: z.string().optional(), userAgent: z.string().optional() });
const consoleLine = objectOf<ReplayConsole>()({ level: z.enum(['error', 'warning', 'pageerror', 'info', 'log']), text: z.string(), atMs: z.number().optional(), atApprox: z.boolean().optional() });
const request = objectOf<ReplayRequest>()({
  method: z.string(), url: z.string(), status: z.number().int().optional(), type: z.string().optional(), startMs: z.number(), durationMs: z.number().optional(), failed: z.boolean(),
});
/** What the step engine reads from the browser and does not report: refused writes are in `writes`, dialogs in `nativeDialogs`, and the rest is never kept. */
export type ReportedObservation = Omit<StepObservation, 'blockedWrites' | 'knownReads' | 'dialogs' | 'initEvents' | 'networkUnavailable' | 'guardGaps'>;
const observation = objectOf<ReportedObservation>()({
  console: z.array(consoleLine), network: z.array(request), info: z.array(consoleLine).optional(), client: client.optional(), startedMs: z.number().optional(),
});

const write = objectOf<ClassifiedRequest>()({
  method: z.string(), path: z.string(), status: z.number().int().optional(), class: z.enum(['in-scope', 'not-allowed', 'unscoped']), operation: z.string().optional(),
  blocked: z.boolean().optional(), why: z.string().optional(), site: z.string().optional(), denied: z.literal(true).optional(), onOpen: z.literal(true).optional(),
});

const nativeDialog = objectOf<NativeDialogRecord>()({
  type: z.enum(NATIVE_DIALOG_TYPES), message: z.string(), answer: z.enum(['accept', 'dismiss', 'leave', 'none']), answered: z.literal(true).optional(),
});

/** The pieces a live session's answers are made of too (`session.ts`). */
export { candidateFields, checkOutcome, diff, nativeDialog, observation, page, write };

const guardIds = [...GUARD_NAMES.map((g) => `guard:${g}`)] as [string, ...string[]];

export const guardSkip = objectOf<GuardSkip>()({ id: z.enum(guardIds), mode: z.enum(['warn', 'off']), source: z.enum(['step', 'context', 'flag']) });
export const matchedBranch = objectOf<MatchedBranch>()({ in: z.string(), branch: z.number().int(), of: z.number().int(), label: z.string() });

/** Where things are on a picture. */
const shownFields = {
  image: sizeSchema.optional(),
  /** The viewport the boxes are in, in CSS pixels. */
  viewport: sizeSchema.optional(),
  /** Where each element is, by identity. */
  boxes: z.record(box).optional(),
  hidden: z.array(z.string()).optional(),
};

/** What became of a picture: stored, or none. */
const pictureOutcomes = [
  z.object({
    kept: z.literal('stored'),
    /** From the answer to the upload request, whether the bytes were asked for or Hoʻike had them. Hoʻike chose it, and the storage key behind it. */
    pictureId: idSchema,
    sha256: sha256Schema,
    bytes: z.number().int().min(1),
    /** Absent when the step said it already. */
    ...shownFields,
  }).strict(),
  z.object({ kept: z.literal('none'), reason: z.string() }).strict(),
] as const;
const picture = z.discriminatedUnion('kept', [...pictureOutcomes]);
export type StepPicture = z.infer<typeof picture>;

/** A picture that was taken, and what is on it. What becomes of it follows in a `picture` event, so the step does not wait for an upload. */
const pendingPicture = z.object({ kept: z.literal('pending'), ...shownFields }).strict();
export type PendingPicture = z.infer<typeof pendingPicture>;

const via = objectOf<CrawlVia>()({ role: z.string(), name: z.string().optional(), region: z.array(landmark).optional(), ordinal: z.number().int().optional() });

/** Scrubbed by `scrubAddress`, which keeps a route after `#`. */
const visitedAddress = z.string().min(1).max(MAX_ADDRESS);

const lookSize = z.object({ width: z.number().positive(), height: z.number().positive() }).strict();
const lookText = z.string().min(1).max(LOOK_LIMITS.text);
const lookName = z.string().min(1).max(LOOK_LIMITS.name);
/** What the look check found on a page (`look/report.ts`). */
export const lookSchema = objectOf<LookReport>()({
  status: z.enum(LOOK_STATUSES), reason: z.enum(LOOK_REASONS).optional(), viewport: lookSize.optional(),
  checks: z.array(objectOf<LookResult>()({ check: z.enum(LOOK_CHECKS), outcome: z.enum(LOOK_OUTCOMES), reason: z.enum(LOOK_REASONS).optional() })).max(LOOK_CHECKS.length),
  problems: z.array(objectOf<LookProblem>()({
    check: z.enum(LOOK_CHECKS), outcome: z.enum(['failed', 'cantTell']), key: z.string().min(1).max(LOOK_LIMITS.text + LOOK_LIMITS.name),
    element: objectOf<NonNullable<LookProblem['element']>>()({ selector: lookText, role: lookName.optional(), name: lookName.optional() }).optional(),
    box: z.object({ x: z.number(), y: z.number(), w: z.number().positive(), h: z.number().positive() }).strict().optional(),
    count: z.number().int().min(1),
    style: objectOf<NonNullable<LookProblem['style']>>()({ variable: lookName, properties: z.array(lookName).min(1).max(LOOK_LIMITS.properties), rule: lookText.optional(), sheet: lookText.optional(), value: lookName.optional() }).optional(),
    image: objectOf<NonNullable<LookProblem['image']>>()({ address: lookText.optional(), shown: lookSize.optional(), natural: lookSize.optional() }).optional(),
    contrast: z.object({ text: lookName, background: lookName, ratio: z.number(), needs: z.number() }).strict().optional(),
    sideways: z.object({ page: z.number(), window: z.number() }).strict().optional(),
    text: lookName.optional(),
  })).max(2 * LOOK_LIMITS.problems),
  notReadable: z.array(lookText).max(LOOK_LIMITS.sheets),
  ms: countSchema,
});

/**
 * One page the browser was on. It names no screen: Hoʻike places the address with the product's current map, which may be newer than the job's.
 */
const visitSchema = z.object({
  at: timeSchema,
  address: visitedAddress,
  title: z.string().max(300).optional(),
  sig: z.string().min(1),
  /** In document order, without any field's value. */
  elements: z.array(objectOf<PageElement>()({ role: z.string(), name: z.string().optional(), region: z.array(landmark).optional() })),
  /** Where the page leads, as far as the runner found out: a link's address, or where a click led. Empty in a journey, which does not look. */
  links: z.array(z.object({ to: visitedAddress, element: via }).strict()).max(5000),
  /** Absent: none of its own. In a step that visited one page, the step's picture is of it. */
  picture: picture.optional(),
  /** Visual faults that the page itself proves. Absent: it wasn't checked. Only a page with a picture is. */
  look: lookSchema.optional(),
}).strict();
export type Visit = z.infer<typeof visitSchema>;
/** The pages of one step, in order. */
export const visitsSchema = z.array(visitSchema).max(50);

/**
 * The bundle's answer, as the bundle's own reader keeps it: a field it does not know is dropped, a string is cut, a list is capped. So an answer that carries anything more than
 * the bundle reports has nowhere to put it.
 */
const bundleResult: SchemaOf<BundleResult> = z.unknown().transform((v, ctx) => {
  const parsed = parseBundleResult(v);
  if (parsed === undefined) ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'is not an answer of the measurement bundle' });
  return parsed as BundleResult;
});

/**
 * What a review capture saw of one screen: the measurement bundle's answer, the elements with their boxes, the page's text as a reviewer reads it, and
 * the screenshots by the id of their upload. What the checks make of it, and every row, is Hoʻike's. Text is scrubbed (e-mail addresses and phone numbers) before it is here.
 */
const measurementSchema = z.object({
  device: objectOf<ReviewDevice>()({ name: z.string().optional(), width: z.number().positive(), height: z.number().positive(), scale: z.number().positive(), touch: z.boolean(), mobile: z.boolean().optional() }),
  /** Absent when the bundle did not answer. */
  bundle: bundleResult.optional(),
  elements: z.array(objectOf<CaptureElement>()({
    identity: z.string(), box: z.object({ x: z.number(), y: z.number(), w: z.number(), h: z.number() }).strict(), role: z.string().optional(), name: z.string().optional(), destination: z.string().optional(),
  })).max(5000),
  snapshot: z.string().max(70_000).optional(),
  /** The screenshots, top to bottom. `index` is the place among the offsets the page was cut at: 0 is the first, which the image checks read. */
  segments: z.array(z.object({ index: countSchema, scrollY: z.number().min(0), pictureId: idSchema, image: sizeSchema.optional() }).strict()).max(COMPARE_LIMITS.segments),
  /** A compare capture's list of what is on the page and where. It always has one, empty when it could not be read (a gap says why); a review capture never does. */
  layout: layoutSchema.optional(),
  viewportHeight: z.number().positive(),
  pageHeight: z.number().min(0),
  gaps: z.array(objectOf<CaptureGap>()({ code: z.enum(CAPTURE_GAP_CODES), detail: z.string().max(300) })).max(100),
  /** Writes the page made while the capture scrolled it. */
  writes: z.array(write).optional(),
  timings: objectOf<CaptureTimings>()({ settleMs: z.number().optional(), segmentsMs: z.number().optional(), bundleMs: z.number().optional(), snapshotMs: z.number().optional(), blocksMs: z.number().optional(), totalMs: z.number().optional() }),
}).strict().refine((m) => m.layout !== undefined || m.segments.length <= REVIEW_SEGMENTS, { message: `only a compare capture has more than ${String(REVIEW_SEGMENTS)} screenshots`, path: ['segments'] });
export type StepMeasurement = z.infer<typeof measurementSchema>;

const viewport = z.object({ width: z.number().positive(), height: z.number().positive(), deviceScaleFactor: z.number().positive() }).strict();

/** More than a run has: a runner says the first ones. */
export const MAX_RECORDING_SPANS = 5000;

const keyed = { contract: z.literal(CONTRACT_VERSION), jobId: idSchema };

const startedSchema = z.object({
  ...keyed,
  type: z.literal('started'),
  at: timeSchema,
  runner: z.object({
    version: z.string().min(1).max(100),
    /** How it runs, for people to read. Who pays, and what may be reached, comes from the runner's key and never from this. */
    where: z.enum(['hosted', 'customer', 'in_process']),
    /** Such as `linux/arm64`. */
    platform: z.string().max(100).optional(),
  }).strict(),
  /** What is known before the first request. A step's `observation.client` fills in the rest. */
  browser: client,
  viewport: viewport.optional(),
}).strict();

/** A journey's step that is running got this far. It says nothing of how the step ends, and one that never arrives is not missed: the step's own event says it all. */
const stageSchema = z.object({ ...keyed, type: z.literal('stage'), at: timeSchema, step: countSchema, stage: z.enum(STEP_STAGES) }).strict();

/** What became of the picture that a journey's step called `pending`. It comes after that step, once for each, and before `finished`. */
const pictureSchema = z.object({ ...keyed, type: z.literal('picture'), at: timeSchema, step: countSchema, picture }).strict();

/** Why a run has no recording. Never the words of an error, which could quote a page. */
export const NO_RECORDING_REASONS = [
  /** The browser never opened, or never got past its sign-in. */ 'not_started',
  /** The capture could not start, or broke. */ 'capture_failed',
  /** Nothing of a page could be shown. */ 'no_pictures',
  /** Hoʻike gave no link for it. */ 'refused', 'upload_failed', 'upload_timeout',
  /** The run was stopped. */ 'cancelled',
] as const;
export type NoRecordingReason = (typeof NO_RECORDING_REASONS)[number];

const since = z.number().int().min(0).max(7 * 24 * 3600_000);
/** What became of a run's recording. Times are ms from the video's start. */
const recordingOutcome = z.discriminatedUnion('kept', [
  z.object({
    kept: z.literal(true),
    /** From the answer to the recording request. */
    recordingId: idSchema,
    ms: since.min(1),
    width: z.number().int().min(1).max(10_000), height: z.number().int().min(1).max(10_000),
    /** It ends before the run does. */
    partial: z.literal(true).optional(),
    /** When each step started. */
    markers: z.array(z.object({ step: countSchema, at: since }).strict()).max(2000),
    /** `held`: the last clean picture stands, because a secret was on the page. `sign_in`: nothing of the page is shown. */
    spans: z.array(z.object({ kind: z.enum(['held', 'sign_in']), from: since, to: since }).strict()).max(MAX_RECORDING_SPANS),
  }).strict(),
  z.object({ kept: z.literal(false), reason: z.enum(NO_RECORDING_REASONS) }).strict(),
]);
export type RecordingOutcome = z.infer<typeof recordingOutcome>;
/** Once, before `finished`, of a journey whose job has `recording`. It never changes the run's result. */
const recordingSchema = z.object({ ...keyed, type: z.literal('recording'), at: timeSchema, recording: recordingOutcome }).strict();

const stepSchema = z.object({
  ...keyed,
  type: z.literal('step'),
  /** 0-based, in the journey. In a crawl, the order in which screens were found. */
  step: countSchema,
  stepId: z.string().optional(),
  status: z.enum(['pass', 'fail', 'skipped']),
  /** Why it failed or was skipped. */
  reason: z.string().optional(),
  /** The action in words. */
  action: z.string(),
  eventKind: z.string().optional(),
  event: engineEvent.optional(),
  target: objectOf<ResolvedTarget>()({ ...candidateFields, ref: z.string() }).optional(),
  selector: z.object({ by: z.enum(SELECTOR_KINDS), value: z.string(), name: z.string().optional() }).strict().optional(),
  /** Why the action itself could not be done. */
  actionError: z.string().optional(),
  /** The page before and after. Absent when the browser had no usable page. */
  before: page.optional(),
  after: page.optional(),
  /** The pages it was on, the one it ended on last. In a crawl, the page this step found. Absent when the step was skipped or the browser had no usable page. */
  visits: visitsSchema.optional(),
  diffs: z.array(diff),
  checks: z.array(checkOutcome),
  screenChecks: z.array(screenCheck),
  observation: observation.optional(),
  /** Every write the step made or tried. In `open` mode this is the list of what was changed. */
  writes: z.array(write),
  nativeDialogs: z.array(nativeDialog).optional(),
  warnings: z.array(z.string()).optional(),
  guardsSkipped: z.array(guardSkip).optional(),
  matched: z.array(matchedBranch).optional(),
  /** Epoch milliseconds: when the step began, its own checks were judged, the screen's were, the last check was, and it ended. */
  times: z.object({ started: timeSchema, judged: timeSchema, screenChecked: timeSchema.optional(), checked: timeSchema.optional(), ended: timeSchema }).strict(),
  timing: z.object({ actMs: z.number(), waitMs: z.number(), readyMs: z.number().optional(), captureMs: z.number().optional() }).strict().optional(),
  /** The browser commands, scrubbed. */
  log: z.array(objectOf<ReplayLogEntry>()({ args: z.array(z.string()), exit: z.number().int(), ms: z.number(), batch: z.number().int().optional() })).optional(),
  picture: z.discriminatedUnion('kept', [...pictureOutcomes, pendingPicture]).optional(),
  /** The review or compare capture of the screen the step landed on (a job whose capture is `review` or `compare`). */
  measurement: measurementSchema.optional(),
}).strict();

export const MAX_WRITES_LISTED = 500;
export const MAX_REFUSED_LISTED = 50;
/** `host`: where it went, with its port, when that is not the target itself (an API of another origin, an error reporter). */
const writtenSchema = z.object({ step: countSchema, method: z.string(), host: z.string().max(300).optional(), path: z.string(), status: z.number().int().optional() }).strict();
export type Written = z.infer<typeof writtenSchema>;

/** The summary a journey run stores today. */
const summarySchema = z.object({
  steps: countSchema,
  failed: z.boolean().optional(),
  failedSteps: z.array(countSchema).optional(),
  skippedSteps: z.array(countSchema).optional(),
  scope: z.object({ stepIndex: countSchema }).strict().optional(),
  fromStep: countSchema.optional(),
  toStep: countSchema.optional(),
  replayed: countSchema.optional(),
  replayFailedAt: countSchema.optional(),
  savePointAt: countSchema.optional(),
  /** No usable page: why the run stopped. Of a crawl: why it stopped before it had seen everything (`crawls.end_reason`). */
  ended: z.string().optional(),
  error: z.string().optional(),
  reason: z.string().optional(),
  cancelled: z.boolean().optional(),
  cancelledAt: countSchema.optional(),
  brokenAtStep: countSchema.optional(),
  /** Only a run that may write openly: what reached the app, or another origin its pages write to, and may have changed it, steps that were only replayed too. `step` is 0-based. Nothing of it was cleaned up. */
  writes: z.array(writtenSchema).max(MAX_WRITES_LISTED).optional(),
  /** How many more there were than the list holds. */
  moreWrites: countSchema.optional(),
  /** Only a run that may write openly: what its pages asked for and the runner's network refused, a site marked live above all. Those requests did not arrive. */
  refused: z.array(refusedAddress).max(MAX_REFUSED_LISTED).optional(),
}).strict();

/** Whether a `reach` job got to the environment. */
const reachSchema = z.object({
  ok: z.boolean(),
  /** Why not, in words for a person. */
  reason: z.string().min(1).max(500).optional(),
  /** Where the browser ended up, which may be a sign-in page elsewhere. */
  address: visitedAddress.optional(),
}).strict().refine((r) => r.ok || r.reason !== undefined, { message: 'one that did not get there says why', path: ['reason'] });
export type ReachResult = z.infer<typeof reachSchema>;

/** How a person's own sign-in went, in the window the runner opened (`own_sign_in`). It never holds anything of the session. */
const ownSignInSchema = z.object({
  ok: z.boolean(),
  /** Why it didn't take, in words for a person. */
  reason: z.string().min(1).max(500).optional(),
  /** The sites besides the app's own that the window was on meanwhile, by origin. */
  followed: z.array(originSchema).max(MAX_OWN_SITES),
  /** The sites besides the app's own that the session is kept for: what later jobs say as `signIn.origins`. */
  sites: z.array(originSchema).max(MAX_OWN_SITES),
}).strict().refine((r) => r.ok || r.reason !== undefined, { message: 'one that didn’t take says why', path: ['reason'] });
export type OwnSignInResult = z.infer<typeof ownSignInSchema>;

/** `summary.error` of a job that was not begun because the session a person made no longer works. It says nothing of the app. */
export const OWN_SESSION_EXPIRED = 'own_session_expired';

/**
 * `summary.error` of a stage that this runner's store stopped; `summary.reason` says why. Of `sign_up`: it can't be written or wouldn't last, and nobody signed up. Of `check`: the account signed
 * in and its values could not be taken into use. They are still pending, so the check may be run again.
 */
export const TEST_ACCOUNT_STORE = 'test_account_store';
/** `summary.error` of a later stage on a runner that doesn't hold the account's values: they are on another one, or were deleted. The account must be made again. */
export const TEST_ACCOUNT_VALUES = 'test_account_values';
/** `summary.error` of a stage of a making that a bot check stopped. A check that lets the browser pass stops nothing and is not told of. */
export const BOT_CHECK_STOPPED = 'bot_check';

/** The most of a page that a failed sign-in sends: lines, and characters of each. */
export const SIGN_IN_PAGE_LIMITS = { text: 60, alerts: 20, chars: 300 } as const;
const pageLines = (most: number) => z.array(z.string().min(1).max(SIGN_IN_PAGE_LIMITS.chars)).max(most);
/** The page a sign-in failed on, as it was then. Its text is scrubbed, and what a field holds is not in it. */
const signInPageSchema = z.object({
  address: visitedAddress,
  title: z.string().min(1).max(SIGN_IN_PAGE_LIMITS.chars).optional(),
  /** What the page shows, line by line, and what it announced (`role="alert"`). Empty when it could not be read. */
  text: pageLines(SIGN_IN_PAGE_LIMITS.text),
  alerts: pageLines(SIGN_IN_PAGE_LIMITS.alerts),
  picture,
}).strict();
export type SignInPage = z.infer<typeof signInPageSchema>;

const finishedSchema = z.object({
  ...keyed,
  type: z.literal('finished'),
  at: timeSchema,
  /** A cancelled job is `error` with `summary.cancelled`. A runner that stops answering never gets to say anything: Hoʻike ends its job as lost. */
  status: z.enum(['passed', 'failed', 'error']),
  summary: summarySchema,
  /** The places a crawl did not go on from, and why. Absent when there was none. A crawl that ended with an error may have some too. */
  skipped: z.array(objectOf<Skipped>()({ address: visitedAddress, reason: z.enum(SKIP_REASONS), link: z.string().max(MAX_SKIPPED_TEXT).optional() })).max(MAX_SKIPPED).optional(),
  /** Only of a `reach` job. */
  reach: reachSchema.optional(),
  /** Only of an `own_sign_in` job. */
  ownSignIn: ownSignInSchema.optional(),
  /** Only of a journey or a sign-in check whose sign-in failed (`summary.error` `sign_in_failed`), when its page could still be looked at. */
  signInPage: signInPageSchema.optional(),
  usage: z.object({ browserSeconds: z.number().min(0), bytesCaptured: countSchema, bytesUploaded: countSchema, picturesTaken: countSchema, picturesKept: countSchema, bytesRecorded: countSchema }).strict(),
}).strict();

export const jobEventSchema = z.discriminatedUnion('type', [startedSchema, stageSchema, stepSchema, pictureSchema, recordingSchema, finishedSchema]);
export type JobEvent = z.infer<typeof jobEventSchema>;
export type StartedEvent = Extract<JobEvent, { type: 'started' }>;
export type StageEvent = Extract<JobEvent, { type: 'stage' }>;
export type StepEvent = Extract<JobEvent, { type: 'step' }>;
export type PictureEvent = Extract<JobEvent, { type: 'picture' }>;
export type RecordingEvent = Extract<JobEvent, { type: 'recording' }>;
export type FinishedEvent = Extract<JobEvent, { type: 'finished' }>;

/**
 * What an event is about. Two events with one key are the same event: the first is kept and a repeat changes nothing. So an event is final: what
 * is not known yet when a step ends (its picture) is an event of its own.
 */
export const eventKey = (e: Pick<JobEvent, 'jobId' | 'type'> & { step?: number; stage?: string }): string =>
  `${e.jobId}:${e.type}${e.step !== undefined ? `:${String(e.step)}` : ''}${e.type === 'stage' ? `:${String(e.stage)}` : ''}`;
