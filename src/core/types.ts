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

export interface RowMatcher {
  exactly?: number;
  atLeast?: number;
  /** Shallow-equality WHERE. Values may be substitution refs like ':fenceId'. */
  where?: Record<string, unknown>;
  /** Per-row column expectations. Values may be substitution refs. */
  shape?: Record<string, unknown>;
}

export interface DataPredicate {
  /** table -> matcher(s) */
  rows?: Record<string, RowMatcher | RowMatcher[]>;
}

export type DataDelta = DataPredicate;

export interface UIStateSig {
  value: string;
}

export interface UIDelta {
  nextSig?: string;
  /** Per-environment exact-sig baselines: { [environmentId]: uss:v1 sig }. */
  pins?: Record<string, string>;
}

export interface EmittedEvent {
  name: string;
  props?: Record<string, unknown>;
}

export type TestStatus =
  | 'proposed' | 'active' | 'stale' | 'quarantined' | 'deprecated' | 'retired';

export interface CodeRef {
  file: string;
  symbol?: string;
}

export interface Provenance {
  authoredBy: 'claude' | 'human' | 'crawl';
  runId: string;
  commit: string;
  date: string;
}

export interface InvariantRef {
  id: string;
  args?: Record<string, unknown>;
}

export type InvariantSet = InvariantRef[];

export interface ExpectationOutcome {
  ui?: UIDelta;
  data?: DataDelta;
  emitted?: EmittedEvent[];
  invariants: InvariantSet;
}

export interface TransitionExpectation {
  id: string;
  surface: { route: string; role: string };
  pre: { ui: UIStateSig; data: DataPredicate };
  event: EngineEvent;
  outcome: ExpectationOutcome;
  relevance: { codeRefs: CodeRef[]; codeHash: string };
  lifecycle: TestStatus;
  provenance: Provenance;
}

/** A test as it is run: who wrote it and which code it covers stay in Hoʻike. */
export type RunnableTest = Omit<TransitionExpectation, 'relevance' | 'provenance'>;

/** One element a step's target name matched, with its identity (src/screens/identity.ts). */
export interface DiffCandidate {
  role: string;
  name?: string;
  region?: Array<{ role: string; name?: string }>;
  ordinal?: number;
  identity: string;
}

export interface Diff {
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

export interface StateDiff {
  passed: boolean;
  diffs: Diff[];
}

export function emptyStateDiff(): StateDiff {
  return { passed: true, diffs: [] };
}

export function stateDiffFrom(diffs: Diff[]): StateDiff {
  return { passed: diffs.length === 0, diffs };
}
