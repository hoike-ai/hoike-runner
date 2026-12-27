export type EventKind =
  | 'click' | 'type' | 'fill' | 'press' | 'scroll' | 'hover' | 'navigate'
  | 'back' | 'forward' | 'select' | 'fileSelect' | 'key' | 'systemEvent'
  // Live authoring. The executor handles `setDate` and `wait`.
  | 'setDate' | 'check' | 'uncheck' | 'wait'
  // Escape hatches. `script` runs page JavaScript (agent-browser `eval`); `raw` runs any allowed agent-browser verb.
  | 'script' | 'raw';

export interface ElementRef {
  /**
   * Driver-stable handle. agent-browser uses '@e1'; FixtureDriver uses synthetic refs. A selector target is
   * encoded in this one string (`@e1`, a bare CSS selector, or `sel:<kind>:<value>`; see medium/browser/target-ref.ts).
   */
  ref: string;
}

export interface EngineEvent {
  kind: EventKind;
  target?: ElementRef;
  payload?: unknown;
}

export interface UIStateSig {
  value: string;
}

export interface InvariantRef {
  id: string;
  args?: Record<string, unknown>;
}

/** One element a step's target name matched, with its identity (src/screens/identity.ts). */
export interface DiffCandidate {
  role: string;
  name?: string;
  region?: Array<{ role: string; name?: string }>;
  ordinal?: number;
  identity: string;
}

export interface Diff {
  /** `count`, `shape` and `event-missing` (and `table`) are made by nothing now. The contract's results may carry them. */
  kind: 'count' | 'shape' | 'event-missing' | 'ui-mismatch' | 'invariant-failed';
  table?: string;
  expected: unknown;
  actual: unknown;
  message: string;
  /** A target-resolution failure: every element the step's name matched, before any role/region/ordinal filter. */
  candidates?: DiffCandidate[];
  /** The identity of the ONE element this diff is about (a disabled target, say). Absent when it is about none, or several. */
  element?: string;
}
