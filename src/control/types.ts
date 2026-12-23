import type { EngineEvent, TestStatus } from '../core/types.js';
import type { Landmark } from '../core/driver.js';
import type { AppBuild, JourneyRunEnvironment } from '../replay/types.js';
import type { DeviceName } from './devices.js';

// ---- Live authoring. Shapes only: step-schema.ts validates them.

/** A named device from the verified allowlist (src/control/devices.ts), or a custom viewport. */
/**
 * Any agent-browser device name (src/control/devices.ts lists the verified ones as suggestions), or an
 * explicit viewport. `scale` defaults to 1. `mobile`, `touch` and `userAgent` are best effort: agent-browser 0.27.0 sets
 * them only through a named device, so the driver reports the rest in `DeviceViewport.notes`.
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

/** A fixture a journey or session starts with: a catalogue name and its string params. */
export interface FixtureRef {
  name: string;
  params?: Record<string, string>;
}

export type WriteMode = 'none' | 'scoped';
/**
 * A journey's own write mode. `open`: it changes data on the site and nothing is cleaned up. It runs only on the owner's own runner, on any site that runner's settings
 * do not mark live, where the environment lets Hoʻike change data. A browser, a session and the step engine never have this mode: see `WriteMode`.
 */
export type JourneyWriteMode = WriteMode | 'open';
/**
 * How much a run captures. `review` is `full` plus a review capture at every step that lands on a screen: a screenshot
 * per scroll segment, the measurement bundle, a scrubbed snapshot and the element boxes. Run code treats it as `full` until lane M adds the
 * review capture (DR-L0-12), so test for `light` (`capture !== 'light'`), not for `full`.
 */
export type CaptureLevel = 'light' | 'full' | 'review' | 'recheck';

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
   * True when a prompt was answered with text the step gave. The text itself is never kept: it is the step's own word, often a fixture's value (an invite code, a member's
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
 * `textLoose` `anyOf`), 1-based. This is how a journey follows a branchy ending ("Echo drafted" or "Echo asked a question") deterministically.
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

/** A condition plus an optional id (`step:<id>` in the transcript) and a label. */
export type Check = Condition & { id?: string; label?: string };

export type StepAllow = 'no-change' | 'failed-request';

// ---- Flexibility for coding agents ----

/** The implicit guards a step, a session or a journey can turn off or downgrade. `guard:sensitive-field` is never overridable. */
export const GUARD_NAMES = ['no-change', 'value', 'option', 'failed-request', 'unscoped-write', 'write-not-allowed', 'denied-write', 'console-error', 'layout'] as const;
export type GuardName = (typeof GUARD_NAMES)[number];
/** `on` fails the step, `warn` reports a warning and passes, `off` does not look. */
export type GuardMode = 'on' | 'warn' | 'off';

/**
 * Guard overrides: per step (`JourneyStep.guards`), per session or per journey (`Journey.guards`). `strict: true` is the
 * spec's fail behaviour for a scoped write outside the allowlist (otherwise it is allowed, recorded `uncontained` and warned).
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
/** A resume point set by recording: the post-step address (fixture outputs as tokens) and its route pattern. */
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

/** One step of a journey: an event, optionally targeting a named element, with an optional expected post-state sig. */
export interface JourneyStep {
  event: EngineEvent;
  targetName?: string;
  /** Picks one element when `targetName` is shared. */
  locator?: TargetLocator;
  expectedSig?: string;
  /** The screen this step should land on. Travels across environments, unlike a sig pin. */
  expectedScreenId?: string;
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

export interface Journey {
  id: string;
  name: string;
  description?: string;
  role: string;
  steps: JourneyStep[];
  lifecycle: TestStatus;
  /** Plain-language summary. Agent-written text stays `draft` until a person approves or edits it. */
  summary?: string;
  summaryStatus?: 'none' | 'draft' | 'approved';
  /** The device every run of this journey uses. Absent = Desktop. */
  device?: DeviceSpec;
  fixture?: FixtureRef;
  /** Absent = 'none' (read-only). Stored rows always carry it (column default 'none'). */
  writes?: JourneyWriteMode;
  story?: Story;
  /** Journey-level guard overrides. */
  guards?: GuardSettings;
  /** The journey's default answer to a native dialog. Absent: dismiss. */
  dialogPolicy?: DialogAnswer;
  /** The files or folders behind its behavior, as the agent that saved it supplied them. Not part of the definition: no approval, no new version. */
  codeRefs?: string[];
  /**
   * The product the journey belongs to, as stored; absent on a journey stored with none, which is the default product's.
   * A run of it is that product's. Not part of the definition: export and import leave it out.
   */
  productId?: string;
  createdAt: string;
  updatedAt: string;
}

/** Input to create a journey (engine fills timestamps + defaults lifecycle 'proposed'). */
export interface JourneyInput {
  id: string;
  name: string;
  description?: string;
  role: string;
  steps: JourneyStep[];
  lifecycle?: TestStatus;
  device?: DeviceSpec;
  fixture?: FixtureRef;
  /** Default 'none'. */
  writes?: JourneyWriteMode;
  story?: Story;
  guards?: GuardSettings;
  dialogPolicy?: DialogAnswer;
  /** Repository paths behind the journey's behavior (M3). */
  codeRefs?: string[];
}

/**
 * Today's run is the journey run: one browser execution, a row of `journey_runs`. Its kind and target say what it ran,
 * and its purpose why. The pass over a release's build is the run (`Run`, below).
 */
export type JourneyRunKind = 'expectation' | 'journey' | 'crawl' | 'selection';
/** `cancelled` is a status of its own: before it, a cancel was `error` with `summary.cancelled`, which backfill `cancelled` rewrites. */
export const JOURNEY_RUN_STATUSES = ['queued', 'running', 'passed', 'failed', 'error', 'cancelled'] as const;
export type JourneyRunStatus = (typeof JOURNEY_RUN_STATUSES)[number];
/** The statuses a journey run ends in. */
export const JOURNEY_RUN_ENDED: ReadonlySet<string> = new Set(['passed', 'failed', 'error', 'cancelled']);
/** Why a journey run was cancelled: a person or an agent asked, its run was cancelled, a new build stopped its run, or it timed out; its release shipped, or auto-start was turned off. `not_allowed`: it was refused before anything was opened; the summary's `message` says why and what to change. `superseded`: a newer commit of its pull request is checked instead, or the pull request was closed. */
export const CANCEL_REASONS = ['person', 'agent', 'run_cancelled', 'build_moved', 'timeout', 'release_shipped', 'auto_start_off', 'not_allowed', 'superseded'] as const;
export type CancelReason = (typeof CANCEL_REASONS)[number];
/**
 * A run: one pass over a release's build, Run 1, Run 2, numbered per release. It has a journey run per journey
 * in its scope, each with attempts. At most one run per product is running. `stopped`: ended early by its release's ship or by
 * auto-start being turned off, and `end_reason` says which.
 */
export const RUN_STATES = ['running', 'finished', 'cancelled', 'stopped_new_build', 'stopped'] as const;
export type RunState = (typeof RUN_STATES)[number];
export const RUN_TRIGGERS = ['auto_start', 'agent'] as const;
export type RunTrigger = (typeof RUN_TRIGGERS)[number];
/** A journey's result in a run or a release, on pages and in tools (`passed_on_retry`: T4). */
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

export interface Run {
  id: string;
  productId: string;
  releaseId: string;
  number: number;
  /** The tested build at start. */
  buildId: string;
  trigger: RunTrigger;
  /** The person (a token's owner); absent for auto-start. */
  startedBy?: string;
  /** `mcp`, or `hoike` for auto-start. */
  startedVia?: string;
  tokenId?: string;
  capture: CaptureLevel;
  /** The journeys queued at start: the run's scope. */
  journeyIds: string[];
  state: RunState;
  /** Who cancelled it. */
  endedBy?: string;
  /** Why it ended early: who cancelled it, or the build that stopped it. */
  endReason?: string;
  startedAt: string;
  finishedAt?: string;
  counts: RunCounts;
  version: number;
}
/**
 * Why an execution was made. `journey_run` belongs to a run; `legacy` is from before purposes, or a test. `pull_request` belongs to a pull check: it
 * never counts, and it says nothing about the test environment or a release.
 */
export const JOURNEY_RUN_PURPOSES = ['journey_run', 'drafting_try', 'verification', 'recheck', 'discovery', 'sign_in_check', 'legacy', 'pull_request'] as const;
export type JourneyRunPurpose = (typeof JOURNEY_RUN_PURPOSES)[number];
export const JOURNEY_RUN_TRIGGERS = ['run', 'rerun', 'drafting', 'analysis', 'verification', 'recapture', 'sign_in_check', 'legacy', 'pull_request'] as const;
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
  kind: JourneyRunKind;
  targetId: string;
  status: JourneyRunStatus;
  /** Why it ran and how it was started. Absent on runs from before, until a backfill. */
  purpose?: JourneyRunPurpose;
  trigger?: JourneyRunTrigger;
  /** A drafting try's proposal: the journey version it shows in. */
  proposalVersionId?: string;
  /** Environment the run targeted (`fixture` in fixture mode). Absent on rows from before screens. */
  envId?: string;
  /** Domain the run belongs to. Absent on rows from before domains. */
  domainId?: string;
  summary?: unknown;
  /** Set on a rerun: the run it was started from, and (journeys) the 0-based step it targeted. */
  rerunOf?: string;
  rerunStep?: number;
  /** Which example.com images staging was running. Absent on older runs. */
  appBuild?: AppBuild;
  /** Live authoring. Absent on older runs: full capture, the journey's own device, no write scope. */
  capture?: CaptureLevel;
  device?: DeviceSpec;
  writeScopeId?: string;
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
  /** The pull check it belongs to, and which execution of its journey there it is (purpose `pull_request` only). */
  pullCheckId?: string;
  pullAttempt?: number;
}

/** Where a queued run stands: `position` is 1 for the next run to start, and `ahead` is the queued runs before it. */
export interface QueuePosition {
  position: number;
  ahead: number;
}

/**
 * What rebuilds a run's job after a restart: kind, target and where it runs, never a secret.
 * `kind` is the run's kind; for a crawl `targetId` is its start address and `crawl` holds its role and size.
 */
export interface JourneyRunLaunch {
  v: 1;
  kind: 'expectation' | 'journey' | 'crawl';
  targetId: string;
  domainId?: string;
  envId?: string;
  capture?: CaptureLevel;
  fromStep?: number;
  toStep?: number;
  /** Run a journey on this device instead of its own (a verification re-capture runs on the device the finding was seen on). Journeys only. */
  device?: DeviceSpec;
  /** The run this one repeats, and (journeys) the single step it reruns. */
  rerun?: { of: string; step?: number };
  /**
   * A crawl's role and size. Discovery: `startUrls`, every address it starts from (the role's discovery start paths on the
   * environment); `buildId`, the build what it sees is observed on; `analysisJobId`, the analysis job that asked for it.
   */
  crawl?: {
    role: string; maxStates?: number; startUrls?: string[]; buildId?: string; analysisJobId?: string;
    /** the person who asked, whose daily crawls are counted. Absent for a crawl Hoʻike started itself. */
    requestedBy?: string;
  };
  /** Journeys, with the `journey_versions` flag on: the version pinned when the run was queued, which it executes whatever lands meanwhile. */
  journeyVersionId?: string;
  /** Flag `queue_priorities`: the browser share this run counts against (auto-start), kept here so a restart holds to it. */
  share?: BrowserShare;
  /**
   * Nobody asked for this run; Hoʻike queued it itself. It waits behind everything a person or an agent started. A run with a
   * `share` is automatic without saying so.
   */
  automatic?: boolean;
  /**
   * A person asked for this journey run in the dashboard; not Hoʻike by itself, and not an agent. Only such a run may send a journey that changes the site again after it did
   * not pass in the release. Absent reads as no, so a caller that forgets it is refused, never let through.
   */
  byPerson?: boolean;
  /** The runner that does this run. Absent: this process, as ever. Kept here so a restart never moves a run to another kind of runner. */
  runner?: RunnerPlace;
  /** The sites this run changes (its workspace and host). Runs that share one wait for each other. Absent: it changes nothing, or only inside its own write scope. */
  writesTo?: string[];
  /** The pull check this run belongs to. A preview is driven only by a run that carries one, of the same product. */
  pullCheck?: PullCheckRun;
}

/** A pull check's execution. `preview`: on the pull request's own preview. `comparison`: the same journey version on the test environment, to see whether it fails there too. */
export interface PullCheckRun {
  id: string;
  /** Which execution of its journey in the check this is, from 1. A comparison takes the next number too. */
  attempt: number;
  on: 'preview' | 'comparison';
  /** How the customer's own runner gets past the preview's sign-in page: the header to send to that origin, and the name of the secret it sends. Never a value. */
  access?: { origin: string; header: string; secret: string };
}

/**
 * Which runners may take a run. Hoʻike decides it when it queues the run. `customer`: a runner with a key of this workspace, for this product or
 * for all of them; it takes no hosted browser. `hosted`: Hoʻike's own runner, and the run takes a hosted browser place like any other.
 * `pullCheckId`: only the runner inside that check's CI job, whose key names the check, may take it.
 */
export type RunnerPlace = { productId: string; kind: 'journey' | 'sweep' | 'crawl' | 'sign_in_check' | 'session' } & ({ runsOn: 'customer'; workspace: string; pullCheckId?: string } | { runsOn: 'hosted' });

/** At most `limit` of a `group`'s runs hold a browser at once: a product's "Browsers a run may use", for what auto-start queues. */
export interface BrowserShare {
  group: string;
  limit: number;
}

/** Why a run is made, written to its row when the row is created. A restart needs none of it, so no launch record holds it. */
export interface JourneyRunOrigin {
  purpose: JourneyRunPurpose;
  trigger?: JourneyRunTrigger;
  /** The old kind of a `legacy` execution. */
  legacyPurpose?: string;
  /** The access token that asked, so the next proposal can take its tries. An id, never the token. */
  tokenId?: string;
  /** An agent's drafting try: it goes to the journey's open proposal, if there is one when the row is written. */
  linkProposal?: boolean;
  /** This execution cleans up after that journey run. Written with the row, so it is never itself cleaned up after. */
  cleanupOf?: string;
  /**
   * A journey run of a run (purpose `journey_run`). `attempt` undefined takes the next one for its journey in the run, in the
   * statement that writes the row. `quarantined`: the journey was quarantined when it was queued, so it does not count.
   */
  run?: { id: string; journeyId: string; attempt?: number; quarantined?: boolean };
  /** The pull check it belongs to (purpose `pull_request` only, which always has one). */
  pullCheck?: Pick<PullCheckRun, 'id' | 'attempt'>;
}

/** What a diagnosis can say the failure is. Claude Code picks one; Hoʻike only stores it. */
export const TRIAGE_CATEGORIES = ['app-bug', 'stale-test', 'flake', 'environment', 'unknown'] as const;
export type TriageCategory = (typeof TRIAGE_CATEGORIES)[number];

export interface TriageRecord {
  id: string;
  runId: string;
  expectationId: string;
  category: string;
  rootCause: string;
  confidence: number;
  suggestedAction: string;
  /** 0-based index of the failing step in a journey run. Absent on old rows and on test runs. */
  failedStepIndex?: number;
  /** Who recorded the diagnosis (an admin's account id) and through which surface. Absent on rows from before 0008. */
  recordedBy?: string;
  via?: string;
  createdAt: string;
}

export type FixTargetKind = 'journey' | 'expectation';
export type FixStatus = 'proposed' | 'applied' | 'superseded' | 'stale' | 'reverted' | 'dismissed';

export interface TriageMessage {
  id: string;
  triageId: string;
  role: 'user' | 'assistant';
  body: string;
  /** Set on an assistant turn that proposed a fix. */
  fixId?: string;
  /** The actor for user turns; absent for assistant turns. */
  author?: string;
  usage?: unknown;
  createdAt: string;
}

/** A proposed change to a journey/test definition: a list of typed ops (see brain/fix-ops.ts), never free-form. */
export interface TriageFix {
  id: string;
  triageId: string;
  /** The chat turn that proposed it; absent when it came from the initial triage. */
  messageId?: string;
  targetKind: FixTargetKind;
  targetId: string;
  ops: unknown[];
  rationale: string;
  status: FixStatus;
  appliedBy?: string;
  appliedAt?: string;
  revertedBy?: string;
  revertedAt?: string;
  createdAt: string;
}

export interface DefinitionChange {
  id: string;
  targetKind: FixTargetKind;
  targetId: string;
  before: unknown;
  after: unknown;
  source: 'triage-fix' | 'triage-fix-revert';
  sourceId?: string;
  actor: string;
  createdAt: string;
}
