import type { ResolvedTarget } from '../screens/identity.js';
import type { Box } from '../core/driver.js';

/** One recorded step of a run, as the replay keeps it. Scrubbed and bounded at write time (src/replay/scrub.ts, bound.ts). */
export interface ReplayStep {
  index: number;
  action: string;
  target?: ResolvedTarget;
  urlBefore?: string;
  urlAfter?: string;
  /** Identities, document order. */
  elementsBefore: string[];
  /** Only on the last recorded step; for step i < last, after(i) is before(i + 1). */
  elementsAfter?: string[];
  screenshotId?: string;
  /** The target's box on the previous step's screenshot, when stored. */
  targetBox?: Box;
  console: ReplayConsole[];
  network: ReplayRequest[];
  checks: ReplayCheck[];
  verdict: 'pass' | 'fail';
  startedAt: string;
  durationMs: number;
  /** When the step's checks ended. `startedAt` is just before its action. */
  endedAt?: string;
  timing?: ReplayTiming;
  /** The action's kind, what failed when the action itself could not be done, and the selector of a step targeted by one: what Technical details needs and the words do not say. */
  eventKind?: string;
  actionError?: string;
  selector?: { by: string; value: string; name?: string };
  /** The raw step log: every browser command of the step, scrubbed and capped. Only at `full` and `review` capture; never part of a replay read. */
  log?: ReplayLogEntry[];
  /** When retention removed this step's replay: the console, network, element lists, selector and raw log. The record stays. */
  expired?: string;
  truncated?: { console?: number; network?: number; elements?: number; checks?: number; log?: number; all?: boolean };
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
  status: string;
  expected?: string;
  actual?: string;
  message?: string;
  /** What the check is, in words (a passing screen check has no message). */
  label?: string;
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
  fixture?: string;
  image?: string;
}

// ---- app build --------------------------------------------------------------------------

export interface AppBuildApp {
  app: string;
  image?: string;
  tag?: string;
  commit?: string;
  rollingOut?: boolean;
  error?: string;
}

export interface AppBuild {
  capturedAt: string;
  /** `readings`: read through the product's build sources by another method than Kubernetes. `apps[].app` is then the app key. */
  source: 'k8s' | 'fixture' | 'readings';
  apps: AppBuildApp[];
  /** An app's image differed between run start and run end: a deploy landed mid-run. */
  changedDuringRun?: boolean;
}
