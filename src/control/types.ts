import type { EngineEvent } from '../core/types.js';
import type { Landmark } from '../core/driver.js';
import type { JourneyRunEnvironment } from '../replay/types.js';
import type { DeviceName } from './devices.js';

// ---- Live authoring. Shapes only: step-schema.ts validates them.

/** A named device from the verified allowlist (src/control/devices.ts), or a custom viewport. */
/**
 * Any agent-browser device name (src/control/devices.ts lists the verified ones as suggestions), or an
 * explicit viewport. `scale` defaults to 1. `mobile`, `touch` and `userAgent` are best effort: agent-browser sets
 * them only through a named device (0.45.1), which is that phone's size in Chrome, with touch, so the driver reports the rest in `DeviceViewport.notes`.
 */
export type DeviceSpec = DeviceName | (string & {}) | CustomDevice;

export interface CustomDevice {
  width: number;
  height: number;
  scale?: number;
  mobile?: boolean;
  touch?: boolean;
  userAgent?: string;
}

/** The step engine's write mode. `scoped`: only the writes its `WritePolicy` allows, which for an `open` journey is every write to the site under test. */
export type WriteMode = 'none' | 'scoped';
/**
 * A journey's own write mode. `open`: it changes data on the site and nothing is cleaned up. It runs only on a runner, on any site that runner's settings
 * do not mark live, where the environment lets Hoʻike change data.
 */
export type JourneyWriteMode = 'none' | 'open';
/**
 * How much a run captures. `review` is `full` plus a review capture at every step that lands on a screen: a screenshot
 * per scroll segment, the measurement bundle, a scrubbed snapshot and the element boxes. Run code treats it as `full` until lane M adds the
 * review capture (DR-L0-12), so test for `light` (`capture !== 'light'`), not for `full`.
 * `compare` judges nothing: it holds each page still and measures it, so that the same page of another build can be laid beside it.
 */
export type CaptureLevel = 'light' | 'full' | 'review' | 'compare';

/** Where a text condition looks: landmark ancestors the line or element must sit in, in order (a subsequence). */
export type ConditionRegion = Landmark[];

export type ElementConditionState = 'present' | 'absent' | 'enabled' | 'disabled' | 'checked' | 'unchecked' | 'expanded' | 'collapsed';

export interface UrlCondition { kind: 'url'; is?: string; pattern?: string; contains?: string }
/** `inFields`: also look in the values of text fields and editors (page text leaves them out), one line per line of the value. */
export interface TextCondition { kind: 'text'; contains: string; gone?: boolean; region?: ConditionRegion; inFields?: boolean }
export interface TextLooseCondition { kind: 'textLoose'; allOf?: string[]; anyOf?: string[]; noneOf?: string[]; minWords?: number; region?: ConditionRegion; inFields?: boolean }
export interface ElementCondition { kind: 'element'; targetName: string; locator?: TargetLocator; state: ElementConditionState }
export interface DialogCondition { kind: 'dialog'; name?: string; state: 'open' | 'closed' }
export interface ValueCondition { kind: 'value'; targetName: string; locator?: TargetLocator; equals?: string; contains?: string }
/** In checks only: the step's observation has a matching request with that outcome. */
export interface RequestCondition { kind: 'request'; method?: string; path: string; outcome: 'ok' | 'failed' | 'none' }
/** The native dialogs a page can raise. `beforeunload` is the "leave site?" prompt. */
export const NATIVE_DIALOG_TYPES = ['alert', 'confirm', 'prompt', 'beforeunload', 'print'] as const;
export type NativeDialogType = (typeof NATIVE_DIALOG_TYPES)[number];

/** One native dialog the page raised during a step, and how Hoʻike's shim answered it. The message is scrubbed and cut to 200 characters. */
export interface NativeDialogRecord {
  type: NativeDialogType;
  message: string;
  /** `accept` and `dismiss` answer a confirm or prompt; `leave` answers a beforeunload; `none` is an alert or a print (nothing to answer). */
  answer: 'accept' | 'dismiss' | 'leave' | 'none';
  /**
   * True when a prompt was answered with text the step gave. The text itself is never kept: it is the step's own word (an invite code, a member's
   * address), and the record goes on to the outcome, the observations and the kit.
   */
  answered?: true;
}

/**
 * In checks only: the step raised a native dialog (an `alert`, `confirm`, `prompt`, `beforeunload` or `print` call), optionally of one
 * `type` and whose message `contains` the text. With `seen: false` it holds when no such dialog was raised. The shim answers by policy so the
 * page never blocks; this is how a journey asserts that one appeared (or did not).
 */
export interface NativeDialogCondition { kind: 'nativeDialog'; type?: NativeDialogType; contains?: string; seen?: boolean }

/** In `when` only: that earlier step ran (was not skipped). */
export interface StepRanCondition { kind: 'stepRan'; stepId: string; ran?: boolean }

/**
 * In `when` and `checks` only: an earlier step's wait (or the check named by `in`) held through the `branch`-th branch of an `any` (or the `branch`-th phrase of a
 * `textLoose` `anyOf`), 1-based. This is how a journey follows a branchy ending ("the assistant drafted" or "the assistant asked a question") deterministically.
 */
export interface MatchedCondition { kind: 'matched'; stepId: string; branch: number; in?: string }

/** A named element a layout or size condition is about: the same name and optional locator an `element` condition takes. */
export interface TargetRef { targetName: string; locator?: TargetLocator }

/** What lies between two elements for `adjacent`: a heading, a landmark (a region, navigation, ...), another interactive element, or anything the snapshot lists. */
export const LAYOUT_BETWEEN_KINDS = ['heading', 'landmark', 'interactive', 'any'] as const;
export type LayoutBetweenKind = (typeof LAYOUT_BETWEEN_KINDS)[number];
export const LAYOUT_RELATIONS = ['above', 'below', 'leftOf', 'rightOf', 'before', 'after', 'adjacent'] as const;
export type LayoutRelation = (typeof LAYOUT_RELATIONS)[number];

/**
 * In checks only (layout checks, LC-1): where `a` sits against `b`. `above`, `below`, `leftOf`, `rightOf` read the boxes (a's bottom is at or above b's top, and so on,
 * within `tolerancePx`); `before` and `after` read the order a screen reader meets them in (the accessibility snapshot); `adjacent` holds when nothing of the `between` kinds
 * (default heading and landmark) lies between them in that order. `maxGapPx` also bounds the space between the facing edges of the boxes.
 */
export interface LayoutCondition {
  kind: 'layout';
  a: TargetRef;
  b: TargetRef;
  relation: LayoutRelation;
  between?: LayoutBetweenKind[];
  maxGapPx?: number;
  tolerancePx?: number;
}

/** In checks only: how big the target is, and how many lines its label wraps to. CSS px (points on an iPhone-class device). */
export interface SizeCondition { kind: 'size'; target: TargetRef; minWidthPx?: number; minHeightPx?: number; maxLines?: number }

export type Predicate = UrlCondition | TextCondition | TextLooseCondition | ElementCondition | DialogCondition | ValueCondition | RequestCondition | NativeDialogCondition | LayoutCondition | SizeCondition | StepRanCondition | MatchedCondition;
/** One predicate, or `any` of predicates (one level only: no nesting). */
export interface AnyCondition { kind: 'any'; of: Predicate[] }
export type Condition = Predicate | AnyCondition;

/** A condition plus an optional id (`step:<id>` in the step's results) and a label. */
export type Check = Condition & { id?: string; label?: string };

export type StepAllow = 'no-change' | 'failed-request';

// ---- Flexibility for coding agents ----

/** What a step goes through while it runs, in order: the page was read, its target was found and can be used, its command returned, the wait after it is over, and it ended where it should. */
export const STEP_STAGES = ['page_ready', 'target_found', 'action_done', 'page_settled', 'screen_confirmed'] as const;
export type StepStage = (typeof STEP_STAGES)[number];

/** The implicit guards a step, a session or a journey can turn off or downgrade. `guard:sensitive-field` is never overridable. */
export const GUARD_NAMES = ['no-change', 'value', 'option', 'failed-request', 'unscoped-write', 'write-not-allowed', 'denied-write', 'console-error', 'layout'] as const;
export type GuardName = (typeof GUARD_NAMES)[number];
/** `on` fails the step, `warn` reports a warning and passes, `off` does not look. */
export type GuardMode = 'on' | 'warn' | 'off';

/**
 * Guard overrides: per step (`JourneyStep.guards`), per session or per journey (`Journey.guards`). `strict: true` is the
 * spec's fail behaviour for a scoped write outside the allowlist (otherwise it is allowed and warned).
 */
export type GuardSettings = Partial<Record<GuardName, GuardMode>> & {
  strict?: boolean;
  /**
   * How long, in milliseconds, a step waits for its target to be there and enabled before it acts (default 10 000; 0 acts at once).
   * It lives here so one object sets it everywhere a guard is set: on a step, a session or a journey. A step's value wins.
   */
  actionTimeoutMs?: number;
};

/** How a selector target is read. The driver encodes it in `EngineEvent.target.ref` (medium/browser/target-ref.ts). */
export const SELECTOR_KINDS = ['ref', 'css', 'text', 'label', 'placeholder', 'alt', 'title', 'testid', 'role'] as const;
export type SelectorKind = (typeof SELECTOR_KINDS)[number];
/**
 * Target an element by selector instead of role + name: an `@ref`, a CSS selector, or a semantic locator (text, label,
 * placeholder, alt, title, test id, or ARIA `role` with the accessible `name`). Recorded as used, marked `fragile`.
 */
export interface Selector { by: SelectorKind; value: string; /** `role` only: the accessible name to match. */ name?: string; /** Match text exactly (not as a substring). */ exact?: boolean }

/**
 * How a step answers a native dialog its action raises. `accept` accepts a confirm, and a prompt with its default value;
 * `dismiss` dismisses (the default for a confirm and a prompt); `{ accept: true, text }` accepts a prompt with that text (templated). An alert is
 * always accepted and a beforeunload always left, whatever this says.
 */
export type DialogAnswer = 'accept' | 'dismiss' | { accept: boolean; text?: string };

/** A step that marks a capture point (design reviewer, phase 2): allowed only in capture-set recipes, state recipes and capture targets. */
export interface CapturePoint { name?: string; state?: string }

export interface StepWhen { if: Condition; withinMs?: number }
export interface StepWait { for: Condition; timeoutMs?: number }
/** A resume point set by recording: the post-step address and its route pattern. */
export interface SavePoint { url: string; route: string }

/** The story a journey tells, approved with the journey itself. `doneWhen` is evaluated deterministically. */
export interface Story { narrative: string; doneWhen: Condition[] }

/**
 * Which of several same-named elements a step means. Only valid with `targetName`. Absent = today's behaviour
 * (the name must be unique, after the link-then-button preference).
 */
export interface TargetLocator {
  /** Pin the role (otherwise the link > button > any preference applies). */
  role?: string;
  /** Landmark ancestors the target must sit in, in order (a subsequence); [] = in no landmark. */
  region?: Landmark[];
  /** 1-based among what is left, document order. A last resort when the region still ties. */
  ordinal?: number;
}

/** One step of a journey: an event, optionally targeting a named element. */
export interface JourneyStep {
  event: EngineEvent;
  targetName?: string;
  /** Picks one element when `targetName` is shared. */
  locator?: TargetLocator;
  /** Stable slug, unique in the journey (`s1`, `s2`, ...). Assigned by recording. */
  id?: string;
  /** Conditional step: false before the action means the step is skipped (a pass with a reason). */
  when?: StepWhen;
  /** Wait for a condition after the action. */
  wait?: StepWait;
  /** Assertions after the wait, at most 10. */
  checks?: Check[];
  allow?: StepAllow[];
  /** Guard overrides for this step. Beats the session and journey settings. */
  guards?: GuardSettings;
  /** A selector target (css, text, label, placeholder, testid or an `@ref`), instead of `targetName`. */
  selector?: Selector;
  /** Set by recording on script, raw and selector steps: less durable than role + name. */
  fragile?: boolean;
  /** How this step answers a native dialog its action raises. Beats the session's and the journey's default. */
  dialog?: DialogAnswer;
  /**
   * Design reviewer, phase 2: marks a capture point. Refused everywhere in phase 1: only a capture-set recipe, state recipe or capture target
   * may carry it, and those arrive in phase 2 (DR-L0-13).
   */
  capture?: CapturePoint;
  savePoint?: SavePoint;
  /** Storyboard caption, at most 200 chars. */
  note?: string;
}

/** A journey step that uses a leg: the leg's own steps, as its latest version has them, take this step's place when a run's job is built. */
export interface LegUse {
  /** Stable slug, unique in the journey, as a step's is. */
  id?: string;
  leg: {
    id: string;
    /** A value for each input the leg asks for. One it has a default for may be left out. */
    inputs?: Record<string, string>;
  };
}

/** What a journey in the library is made of: its own steps, and legs. A runner only ever gets plain steps. */
export type LibraryStep = JourneyStep | LegUse;

/** A journey is drafting until a full pass of its steps makes it ready. Runs take the ready ones. A retired one is kept in the library and left out of runs. */
export const JOURNEY_LIFECYCLES = ['drafting', 'ready', 'retired'] as const;
export type JourneyLifecycle = (typeof JOURNEY_LIFECYCLES)[number];

export interface Journey {
  id: string;
  name: string;
  description?: string;
  role: string;
  steps: LibraryStep[];
  lifecycle: JourneyLifecycle;
  /** Plain-language summary. */
  summary?: string;
  /** The device every run of this journey uses. Absent = Desktop. */
  device?: DeviceSpec;
  /** Absent = 'none' (read-only). Stored rows always carry it (column default 'none'). */
  writes?: JourneyWriteMode;
  story?: Story;
  /** Journey-level guard overrides. */
  guards?: GuardSettings;
  /** The journey's default answer to a native dialog. Absent: dismiss. */
  dialogPolicy?: DialogAnswer;
  /**
   * The product the journey belongs to, as stored; absent on a journey stored with none, which is the default product's.
   * A run of it is that product's. Not part of the definition: export and import leave it out.
   */
  productId?: string;
  createdAt: string;
  updatedAt: string;
}

/** Input to create a journey, which is active once saved. */
export interface JourneyInput {
  id: string;
  name: string;
  description?: string;
  role: string;
  steps: LibraryStep[];
  device?: DeviceSpec;
  /** Default 'none'. */
  writes?: JourneyWriteMode;
  story?: Story;
  guards?: GuardSettings;
  dialogPolicy?: DialogAnswer;
}

// A journey run is one execution of a journey in a browser: a row of `journey_runs`, whose target is the journey and whose purpose says why it was made.
// A run (`Run`, below) is made of them. A crawl is not one: it has its own row (src/crawls/store.ts).
export const JOURNEY_RUN_STATUSES = ['queued', 'running', 'passed', 'failed', 'error', 'cancelled'] as const;
export type JourneyRunStatus = (typeof JOURNEY_RUN_STATUSES)[number];
/** The statuses a journey run ends in. */
export const JOURNEY_RUN_ENDED: ReadonlySet<string> = new Set(['passed', 'failed', 'error', 'cancelled']);
/** Why a journey run was cancelled: a person or an agent asked, its run was cancelled, or it timed out. `not_allowed`: it was refused before anything was opened; the summary's `message` says why and what to change. */
export const CANCEL_REASONS = ['person', 'agent', 'run_cancelled', 'timeout', 'not_allowed'] as const;
export type CancelReason = (typeof CANCEL_REASONS)[number];
/**
 * A run: one or more journeys, run at one environment because someone asked, numbered per environment. It has a journey run per journey in its scope, each with attempts. At most one
 * run per environment is running.
 */
export const RUN_STATES = ['running', 'finished', 'cancelled'] as const;
export type RunState = (typeof RUN_STATES)[number];
/** Who asks for a run: a person in the dashboard, a person's agent, or a step of the product's own pipeline. */
export const ASKED_VIA = ['person', 'agent', 'pipeline'] as const;
export type AskedVia = (typeof ASKED_VIA)[number];
/** What a run that ended says of the app. `could_not_finish`: nothing failed, and not every journey that counts got its answer. */
export const RUN_VERDICTS = ['passed', 'failed', 'could_not_finish'] as const;
export type RunVerdict = (typeof RUN_VERDICTS)[number];
/** A journey's result in a run, on pages and in tools (`passed_on_retry`: T4). */
export const JOURNEY_RESULTS = ['passed', 'passed_on_retry', 'failed', 'not_run'] as const;
export type JourneyResult = (typeof JOURNEY_RESULTS)[number];

/** Each journey of a run by its latest attempt (`runs.counts`). `passedOnRetry` is in no `passed` count. */
export interface RunCounts {
  journeys: number;
  passed: number;
  passedOnRetry: number;
  failed: number;
  notRun: number;
  running: number;
  queued: number;
}

/** A journey that matched the tags a run was asked for and could not run: a draft, one that only cleans up after another, or one that makes or deletes test accounts. `name`: as it was then. */
export interface LeftOut { id: string; name: string; why: 'drafting' | 'cleanup' | 'test_accounts' }

export interface Run {
  id: string;
  productId: string;
  /** Where it ran. Its results are that environment's. */
  environmentId: string;
  /** Of its environment's runs, in the order they started. It never changes. */
  number: number;
  /** What was deployed there, in the words of whoever asked, else of the last deploy report. Nothing depends on it. */
  version?: string;
  /** The person who asked, themselves or through their agent. Absent on a pipeline's run. */
  askedBy?: string;
  askedVia: AskedVia;
  tokenId?: string;
  capture: CaptureLevel;
  /** The journeys queued at start: the run's scope. */
  journeyIds: string[];
  state: RunState;
  /** Who cancelled it. */
  endedBy?: string;
  /** Why it was cancelled: one of `CANCEL_REASONS`. */
  endReason?: string;
  startedAt: string;
  finishedAt?: string;
  counts: RunCounts;
  /** Absent while it is running. */
  verdict?: RunVerdict;
  /** The runner chosen for it: a runner key's id, or `hoike` for Hoʻike's own. Absent: nobody chose, and the product's keys decide. */
  runner?: string;
  /** Given when it was started, and fixed. */
  tags: string[];
  /** The filter by tags that picked its journeys. Absent: they were not picked by tags. */
  askedTags?: string;
  leftOut: LeftOut[];
}
/**
 * Why an execution was made. `journey_run` belongs to a run; `legacy` is a run from before purposes, and nothing writes it now. `compare` only takes
 * pictures and measurements of pages, and judges nothing.
 */
export const JOURNEY_RUN_PURPOSES = ['journey_run', 'drafting_try', 'verification', 'sign_in_check', 'legacy', 'compare'] as const;
export type JourneyRunPurpose = (typeof JOURNEY_RUN_PURPOSES)[number];
export const JOURNEY_RUN_TRIGGERS = ['run', 'rerun', 'drafting', 'verification', 'recapture', 'sign_in_check', 'legacy', 'compare'] as const;
export type JourneyRunTrigger = (typeof JOURNEY_RUN_TRIGGERS)[number];

/**
 * A stored status as this image knows it. A value it does not know (a later slice adds `cancelled`) reads as `error`, so a rolled-back
 * image still lists, ends and reruns the row.
 */
export function parseJourneyRunStatus(v: unknown): JourneyRunStatus {
  return (JOURNEY_RUN_STATUSES as readonly unknown[]).includes(v) ? (v as JourneyRunStatus) : 'error';
}

export interface JourneyRunRecord {
  id: string;
  targetId: string;
  status: JourneyRunStatus;
  /** Why it ran and how it was started. Absent on runs from before, until a backfill. */
  purpose?: JourneyRunPurpose;
  trigger?: JourneyRunTrigger;
  /** The environment it ran on, or the comparison's preview. Absent: the built-in fixture, or an environment that is gone. */
  envId?: string;
  /** The product it belongs to. Every stored one has it. */
  productId?: string;
  summary?: unknown;
  /** Set on a rerun: the run it was started from, and (journeys) the 0-based step it targeted. */
  rerunOf?: string;
  rerunStep?: number;
  /** A crawl's: what was deployed, as its environment last reported it. A journey run of a run has its run's. */
  version?: string;
  /** Live authoring. Absent on older runs: full capture, the journey's own device. */
  capture?: CaptureLevel;
  device?: DeviceSpec;
  /** The 0-based step a resumed run recorded from. */
  fromStep?: number;
  /** The 0-based step a ranged run stopped after. */
  toStep?: number;
  /** When the run was asked for. Every list sorts by it. */
  startedAt: string;
  /** When the run left the queue and started. Absent while it is queued, and on older runs. */
  runningAt?: string;
  /** Where a queued run stands in the queue. Added by the API when it answers about a queued run; never stored. */
  queue?: QueuePosition;
  finishedAt?: string;
  /** The browser, viewport, address and account the journey run used. */
  environment?: JourneyRunEnvironment;
  /** A journey run's run and attempt (purpose `journey_run` only), and why it was cancelled. */
  runId?: string;
  attempt?: number;
  cancelReason?: CancelReason;
  journeyId?: string;
  /** The release of the runner that did it, by number, and the source commit that release was made from, as the runner said when it was handed it. */
  runnerRelease?: number;
  runnerSource?: string;
  /** Its journey's, as they were when it was queued. Absent: none. */
  tags?: string[];
}

/** Where a queued run stands: `position` is 1 for the next run to start, and `ahead` is the queued runs before it. */
export interface QueuePosition {
  position: number;
  ahead: number;
}

/**
 * What rebuilds a journey run's job after a restart: its target and where it runs, never a secret.
 */
export interface JourneyRunLaunch {
  v: 1;
  targetId: string;
  productId?: string;
  envId?: string;
  capture?: CaptureLevel;
  fromStep?: number;
  toStep?: number;
  /** Run the journey on this device instead of its own (a verification re-capture runs on the device the finding was seen on). */
  device?: DeviceSpec;
  /** The run this one repeats, and the single step it reruns. */
  rerun?: { of: string; step?: number };
  /** The version pinned when the run was queued, which it executes whatever lands meanwhile. */
  journeyVersionId?: string;
  /** The version of each leg the journey used when the run was queued, which it keeps in the same way. Absent: it uses none. */
  legVersions?: string[];
  /** The browser share this run counts against (a comparison's), kept here so a restart holds to it. */
  share?: BrowserShare;
  /**
   * Nobody asked for this run; Hoʻike queued it itself. It waits behind everything a person or an agent started. A run with a
   * `share` is automatic without saying so.
   */
  automatic?: boolean;
  /** The runner that does this run. Absent: this process, as ever. Kept here so a restart never moves a run to another kind of runner. */
  runner?: RunnerPlace;
  /** The sites this run changes (its workspace and host). Runs that share one wait for each other. Absent: it changes nothing. */
  writesTo?: string[];
  /** What this run takes its pictures for. It changes nothing and judges nothing. */
  comparison?: ComparisonRun;
}

/** An execution that captures pages for one side of a comparison. */
export interface ComparisonRun {
  of: { id: string; side: 'before' | 'after' };
  /** The addresses to open one after another, as paths, instead of a stored journey's steps. */
  pages?: { role: string; paths: string[] };
}

/**
 * Which runners may take a run. Hoʻike decides it when it queues the run. `customer`: a runner with a key of this workspace, for this product or
 * for all of them; it takes no hosted browser. `hosted`: Hoʻike's own runner, and the run takes a hosted browser place like any other.
 * `runnerKeyId`: only the runner with that key may take it, because what it opens is on that runner's own computer.
 */
export type RunnerPlace = { productId: string; kind: 'journey' | 'sweep' | 'crawl' | 'sign_in_check' | 'session' | 'reach' | 'own_sign_in' } & ({ runsOn: 'customer'; workspace: string; runnerKeyId?: string } | { runsOn: 'hosted' });

/** At most `limit` of a `group`'s runs hold a browser at once: a product's comparisons, so they never take every browser. */
export interface BrowserShare {
  group: string;
  limit: number;
}

/** Why a run is made, written to its row when the row is created. A restart needs none of it, so no launch record holds it. */
export interface JourneyRunOrigin {
  purpose: JourneyRunPurpose;
  trigger?: JourneyRunTrigger;
  /** The access token that asked. An id, never the token. */
  tokenId?: string;
  /** This execution cleans up after that journey run. Written with the row, so it is never itself cleaned up after. */
  cleanupOf?: string;
  /**
   * A journey run of a run (purpose `journey_run`). `attempt` undefined takes the next one for its journey in the run, in the
   * statement that writes the row.
   */
  run?: { id: string; journeyId: string; attempt?: number };
  /** The comparison it captures for (purpose `compare` only). A run that keeps a build's pictures belongs to none. */
  comparisonId?: string;
}
