import type { Box, IsoDateTime, JsonValue } from './common.js';

// An observation is a fact Hoʻike computed, never a judgment. A few are turned into findings; the rest are shown to the reviewer.

/**
 * `fail`: a check's objective failure. `incomplete`: the engine could not decide (axe's `incomplete`: needs review). `signal`: a number or a
 * pattern a reviewer should weigh (the composition checks always give signals). `pass-summary`: the check passed; `value.count` says on how
 * many things (coverage). `timeout`: the check ran out of its time box.
 */
export const OBSERVATION_OUTCOMES = ['fail', 'incomplete', 'signal', 'pass-summary', 'timeout'] as const;
export type ObservationOutcome = (typeof OBSERVATION_OUTCOMES)[number];

/** axe's impact levels; they map to severity 1 to 4. */
export const AXE_IMPACTS = ['minor', 'moderate', 'serious', 'critical'] as const;
export type AxeImpact = (typeof AXE_IMPACTS)[number];

/** Which basis computed it: the page's DOM or the decoded image. The composition checks have both and the two can be compared. */
export type ObservationBasis = 'dom' | 'image';

export interface Observation {
  /** `axe:color-contrast`, `hk:reflow`, `wv:inp`. */
  check: string;
  /** The bundle's version (`hoike-measure@3fa1c2d4`) or `axe-core@4.14.0`. */
  checkVersion: string;
  outcome: ObservationOutcome;
  /** The element, as unique-targets identities are written. */
  identity?: string;
  /** CSS px in document coordinates (a page) or points (a supplied screenshot). */
  box?: Box;
  /** What was measured: `{w: 32, h: 32, gapPx: 4}`, `{ratio: 3.1}`, `{ms: 412}`, `{count: 12}`. */
  value?: JsonValue;
  /** What it was compared with: `{min: 24}`. */
  threshold?: JsonValue;
  /** Requirement ids the check implements (a copy at observation time). */
  implements: string[];
  /** Built from the check's category leaf and the anchor; the same issue in the same place has the same fingerprint. */
  fingerprint: string;
  impact?: AxeImpact;
  /** One plain sentence for a reviewer: "Button "Save" is 32 × 32 px." At most 300 characters. */
  summary?: string;
  basis?: ObservationBasis;
}

/** An observation as stored (`review_observations`). */
export interface ObservationRecord extends Observation {
  id: number;
  captureId: string;
  createdAt: IsoDateTime;
}

/** The order checks are grouped in a reviewer's view: failures first. */
export const OUTCOME_ORDER: Record<ObservationOutcome, number> = { fail: 0, timeout: 1, incomplete: 2, signal: 3, 'pass-summary': 4 };
