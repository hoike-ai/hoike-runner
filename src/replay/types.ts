import type { ResolvedTarget } from '../screens/identity.js';
import type { Box } from '../core/driver.js';
import type { DiffCandidate } from '../core/types.js';

/** What became of a step. One its condition skipped did nothing. */
export type StepStatus = 'passed' | 'failed' | 'skipped';
export type CheckResultStatus = 'passed' | 'failed' | 'not_applicable' | 'skipped';

/** One recorded step of a journey run: what became of it, what its checks said, and its replay. Scrubbed when it is written. */
export interface ReplayStep extends StepEvidence {
  index: number;
  status: StepStatus;
  /** What it did, in words. */
  action: string;
  /** What it is to do, in words, with the screen it is to land on. */
  description?: string;
  /** Why it was skipped. */
  skipReason?: string;
  /** Why the step itself could not be done, or did not land where it should. What its checks found is theirs. */
  failure?: StepFailure[];
  /** The element it acted on. */
  target?: ResolvedTarget;
  /** The signature of the page it left, and the screen that page is. */
  observedSig?: string;
  screenId?: string;
  screenshotId?: string;
  /** The step's own checks, then its screen's. */
  checks: ReplayCheck[];
  /** Just before its action, and when its checks ended. */
  startedAt?: string;
  endedAt?: string;
  timing?: ReplayTiming;
}

export interface StepFailure {
  expected?: unknown;
  actual?: unknown;
  message: string;
  /** Every element the step's name matched, when it could not be told which was meant. */
  candidates?: DiffCandidate[];
  /** Where the element it is about is on the step's screenshot, in the image's own pixels. */
  box?: Box;
}

/** A step's replay: what the page asked for, said and showed. Bounded when it is written (src/replay/bound.ts), and what retention removes. */
export interface StepEvidence {
  urlBefore?: string;
  urlAfter?: string;
  /** Identities, document order. */
  elementsBefore: string[];
  /** Only on the last recorded step; for step i < last, after(i) is before(i + 1). */
  elementsAfter?: string[];
  /** The target's box on the previous step's screenshot, when stored. */
  targetBox?: Box;
  console: ReplayConsole[];
  network: ReplayRequest[];
  durationMs?: number;
  /** The action's kind, what failed when the action itself could not be done, and the selector of a step targeted by one: what Technical details needs and the words do not say. */
  eventKind?: string;
  actionError?: string;
  selector?: { by: string; value: string; name?: string };
  /** The raw step log: every browser command of the step, scrubbed and capped. Only at `full` and `review` capture; never part of a replay read. */
  log?: ReplayLogEntry[];
  /** When retention removed this step's replay: the console, network, element lists, selector and raw log. The record stays. */
  expired?: string;
  truncated?: { console?: number; network?: number; elements?: number; log?: number; all?: boolean };
}

export interface ReplayConsole {
  level: 'error' | 'warning' | 'pageerror' | 'info' | 'log';
  text: string;
  /** Milliseconds from the step's start. agent-browser 0.27.0 gives no time per entry, so it is the step's start, marked approximate. */
  atMs?: number;
  atApprox?: boolean;
}

export interface ReplayRequest {
  method: string;
  url: string;
  status?: number;
  type?: string;
  /** Milliseconds from the step's start. */
  startMs: number;
  durationMs?: number;
  /** No status, or status >= 400. */
  failed: boolean;
}

export interface ReplayCheck {
  id: string;
  status: CheckResultStatus;
  /** What the check is, in words. */
  label?: string;
  expected?: string;
  actual?: string;
  /** Why it failed, or was not judged. */
  message?: string;
  /** Milliseconds from the step's start at which the check was judged. */
  atMs?: number;
  /** Where the element the check resolved is on the step's screenshot, in the image's own pixels. Absent: no one element, or not in the picture. */
  box?: Box;
}

/** The timing columns of `journey_run_steps`. */
export interface ReplayTiming { actMs?: number; waitMs?: number; readyMs?: number; captureMs?: number }

/**
 * One agent-browser command of a step: its arguments (scrubbed), how it exited (0 done, 1 failed, -1 stopped or timed out) and how long it
 * took. Commands sent together in one process share one time: `batch` is how many, and `ms` is the whole batch.
 */
export interface ReplayLogEntry { args: string[]; exit: number; ms: number; batch?: number }

/** What a journey run's browser was and where it went. Never a secret. */
export interface JourneyRunEnvironment {
  browser?: { name: string; version: string };
  agentBrowser?: string;
  userAgent?: string;
  viewport?: { width: number; height: number; deviceScaleFactor: number };
  device: string;
  baseUrl?: string;
  allowedOrigins: string[];
  locale?: string;
  timezone?: string;
  account: string;
  image?: string;
  /** Of a run that changes data: that nothing showed its environment is Production, and what Hoʻike could not check, in words. */
  productionSign?: string;
  /** The sign-in typed a fixed test code, a saved value, because its field showed: the values' names. Never on Production. */
  signInTestCode?: string;
}
