import type { A11ySnapshot, BrowserDriver, Landmark, NetworkEntry, StorageRead } from '../core/driver.js';
import type { Diff } from '../core/types.js';
import type { ClassifiedRequest, WritePolicy } from '../core/write-policy.js';
import type { ResolvedTarget } from '../screens/identity.js';
import type { StepObservation } from '../replay/scrub.js';
import type { SessionChecks } from '../review/measure/session-checks.js';
import type { Check, Condition, DialogAnswer, GuardMode, GuardSettings, JourneyStep, LayoutCondition, NativeDialogRecord, StepStage, TargetLocator, WriteMode } from '../control/types.js';

// The step engine's shared contract. Sessions and services are Hoʻike's.

/** One page, read once: the address, its route pattern, and the extended snapshot. */
export interface PageState {
  url: string;
  /** The address as a route pattern (`/groups/:id/meetings`), ids replaced. */
  route: string;
  snapshot: A11ySnapshot;
  takenAt: string;
}

export interface CheckOutcome {
  /** `step:<checkId>`, `guard:<name>` or `story:done`. */
  id: string;
  kind: string;
  /** The condition in plain words. */
  label: string;
  status: 'pass' | 'fail' | 'not-applicable';
  expected?: string;
  actual?: string;
  /** A guard downgraded to a warning. Its status is `not-applicable` and `actual` says what was seen. */
  warning?: boolean;
  /** Item 8b: the branch of an `any` (or the phrase of a `textLoose` `anyOf`) that held, 1-based. */
  branch?: { index: number; of: number; label: string };
  /** The identity of the ONE element the check resolved. Absent when it resolved none, or several. */
  element?: string;
}

/** Item 8b: which branch of a branchy condition held in a step: its wait (`in: 'wait'`) or the check with that id. A later step's `matched` condition tests it. */
export interface MatchedBranch {
  in: string;
  branch: number;
  of: number;
  label: string;
}

/** A guard that was turned off or downgraded for this step, and where the setting came from. */
export interface GuardSkip {
  /** `guard:no-change`, ... */
  id: string;
  mode: Exclude<GuardMode, 'on'>;
  source: 'step' | 'context' | 'flag';
}

/** What a step changed between its before and after page states. Every list is bounded; `more` carries the counts left out. */
export interface ChangeSummary {
  none: boolean;
  url?: { from: string; to: string };
  newScreen: boolean;
  dialogsOpened: string[];
  dialogsClosed: string[];
  /** Element identities, at most 15 each. */
  added: string[];
  removed: string[];
  /** At most 10, redacted. */
  values: Array<{ target: string; before?: string; after?: string }>;
  states: Array<{ target: string; before: string[]; after: string[] }>;
  /** At most 10 lines of at most 200 characters. */
  textAdded: string[];
  textRemoved: string[];
  writes: ClassifiedRequest[];
  more?: { added?: number; removed?: number; values?: number; textAdded?: number; textRemoved?: number };
}

export interface StepOutcome {
  status: 'pass' | 'fail' | 'skipped';
  reason?: string;
  /** The action in plain words. */
  action: string;
  /** The resolved event (target ref included). */
  event?: JourneyStep['event'];
  target?: ResolvedTarget;
  before: PageState;
  after: PageState;
  changes: ChangeSummary;
  /** Explicit checks plus guards. */
  checks: CheckOutcome[];
  /** Scrubbed. */
  observation?: StepObservation;
  writes: ClassifiedRequest[];
  /** The failures, each with what was expected and what was there. */
  diffs: Diff[];
  /** The step as it should be recorded: minimal locator, and the tag turned back into its token. */
  recordable: JourneyStep;
  /** `readyMs`: how long the step waited for its target to be there and enabled before it acted (absent when it did not wait). */
  timing: { actMs: number; waitMs: number; totalMs: number; readyMs?: number };
  /** What a `script` or `raw` step returned: JSON, scrubbed of auth secrets and size-capped. */
  result?: unknown;
  /** Plain-words warnings (a write outside the allowlist, a guard downgraded to a warning). */
  warnings?: string[];
  /** The guards turned off or downgraded for this step. */
  guardsSkipped?: GuardSkip[];
  /** The step only read (a `get`, `is`, `snapshot`, ... raw verb): there is nothing to replay, so it is not recorded. */
  readOnly?: boolean;
  /** A selector step that has a role + name form, which is the more durable way to record it. */
  suggestion?: { targetName: string; locator?: TargetLocator; why: string };
  /** Item 8b: the branch each `any` (or `anyOf`) in this step's wait and checks held through, so a later `matched` condition can follow it. */
  matched?: MatchedBranch[];
  /**
   * The native dialogs (`alert`, `confirm`, `prompt`, `beforeunload`, `print`) the page raised during the step, and how Hoʻike answered each, in
   * order. Absent when none was raised or the browser could not say; a `nativeDialog` check says which.
   */
  nativeDialogs?: NativeDialogRecord[];
}

export interface StepContext {
  driver: BrowserDriver;
  baseUrl?: string;
  allowedOrigins?: string[];
  /** What the closed template vocabulary stands for. */
  templates: { gen: { tag: string; now(): Date } };
  writes: WriteMode;
  writePolicy?: WritePolicy;
  capture: 'light' | 'full';
  /** Ids of the steps that ran (were not skipped) so far, for `stepRan`. */
  ranSteps: ReadonlySet<string>;
  /** Epoch ms the step must finish by. */
  deadline: number;
  signal?: AbortSignal;
  /** The session's or journey's guard overrides (already merged). A step's own `guards` beat them. */
  guards?: GuardSettings;
  /** Told of each stage the step reaches, as it does. It must not throw, and the step does not wait for it. The last stage, `screen_confirmed`, is the caller's to know. */
  onStage?: (stage: Exclude<StepStage, 'screen_confirmed'>) => void;
  /** The session's or journey's default answer to a native dialog. A step's own `dialog` beats it. Absent: dismiss. */
  dialogPolicy?: DialogAnswer;
  /**
   * A live session only: an action's error is told in the browser's own words, which whoever drives the session needs to fix a script or a selector, and who sees the page anyway.
   * Absent, as in every job: a reason is kept and read by others, so it has what the error means, or its type (`plainError`).
   */
  browserWords?: true;
  /** Told each error whose words a reason leaves out, for the log of the computer the browser is on. It must not throw. */
  heard?: (err: unknown) => void;
}

/**
 * Opt-in extras a look or a step can bring back, read from the driver and already scrubbed there: no bodies, no auth
 * values. A step's extras ride on the `StepsResult`, a look's on the `ScreenView`.
 */
export interface ScreenExtras {
  /** The requests the page made since the last read (method, scrubbed address, status). */
  network?: NetworkEntry[];
  /** Console messages, then uncaught page errors (level `pageerror`). */
  console?: Array<{ level: string; text: string }>;
  /** Local and session storage and cookie names; auth values are `[redacted]`. */
  storage?: StorageRead;
  /** The page's whole accessibility tree as indented lines, not bounded like `elements`. */
  snapshot?: string;
  /** The measurement bundle run on this page: axe-core, Hoʻike's DOM checks and the composition checks. Nothing is stored. */
  checks?: SessionChecks;
  /** Layout checks (LC-1), `suggestChecks: true`: layout facts that hold on this page now, for the targets the steps touched. Proposals only: nothing is added to the draft. */
  proposedChecks?: ProposedCheck[];
  /** Extras that were asked for and could not be read, with why. */
  unavailable?: Array<{ extra: string; reason: string }>;
}

/** How much a look or a step brings back. */
export type DetailLevel = 'summary' | 'normal' | 'full';
export const EXTRA_NAMES = ['text', 'elements', 'snapshot', 'screenshot', 'network', 'console', 'storage', 'checks'] as const;
export type ExtraName = (typeof EXTRA_NAMES)[number];

/** One screen as Claude Code sees it (`get_session_screen`). Bounded and redacted. */
export interface ScreenView extends ScreenExtras {
  url: string;
  route: string;
  viewport: { width: number; height: number };
  dialogs: Landmark[];
  /** At most 150. */
  elements: Array<{
    identity: string;
    role: string;
    name?: string;
    region?: Landmark[];
    ordinal?: number;
    value?: string;
    options?: Array<{ label: string; selected: boolean }>;
    states?: string[];
  }>;
  /** At most 120 lines or 4 000 characters, redacted. */
  text: string[];
  alerts: string[];
  screenshotId?: string;
  /** What the look check found on the page of that screenshot, in lines. Hoʻike writes them. */
  look?: string[];
  /** How many elements and text lines the page has, before the bounds above (so `detail: "summary"` can omit the lists). */
  counts?: { elements: number; textLines: number };
}

/** What the pod's rollback levers make the implicit guards do by default (`HOIKE_NO_CHANGE_GUARD`, `HOIKE_UNSCOPED_WRITES`). */
export interface GuardDefaults {
  noChangeGuard: 'on' | 'off';
  /** `fail`: a write in a read-only step fails it. `warn`: it passes with a warning (the first rollout runs this). */
  unscopedWrites: 'fail' | 'warn';
}

export interface StepEngine {
  /** The flags the engine runs with, when it can say (`get_status` and the vocabulary report them). */
  readonly flags?: GuardDefaults;
  execute(step: JourneyStep, ctx: StepContext): Promise<StepOutcome>;
  /** `extras.detail` and `extras.text`/`extras.elements` shape the `ScreenView`; `viewport` overrides the driver's. */
  /** `reuseMs`: show the page as the step that just ran read it (if nothing has run since, and it is that recent) instead of reading it again. */
  observe(ctx: StepContext, extras?: { viewport?: { width: number; height: number }; detail?: DetailLevel; text?: boolean; elements?: boolean; reuseMs?: number }): Promise<{ state: PageState; screen: ScreenView }>;
  evaluate(conditions: Array<Condition | Check>, state: PageState, observation?: StepObservation, extras?: { ranSteps?: ReadonlySet<string> }): CheckOutcome[];
}

export interface StoryProgress {
  done: boolean;
  /** The unmet conditions in plain words. */
  unmet: string[];
}

export interface ProposedCheck {
  /** Index of the step in this call that touched the target. */
  stepIndex: number;
  /** The check, ready to put in a step's `checks`. */
  check: LayoutCondition;
  /** Why it is proposed, in words. */
  why: string;
}
