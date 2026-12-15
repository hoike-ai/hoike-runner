import type { ResolvedTarget } from '../screens/identity.js';
import type { EngineEvent, Diff } from './types.js';

export type CheckStatus = 'pass' | 'fail' | 'not-applicable' | 'skipped';
export type EntryKind = 'expectation' | 'journey-step' | 'screen-check';

export interface TranscriptEntry {
  runId: string;
  expectationId: string;
  verdict: 'pass' | 'fail';
  event: EngineEvent;
  observedSig: string;
  diffs: Diff[];
  ts: number;
  /** Optional screens-library fields; old rows have none of them. */
  stepIndex?: number;
  entryKind?: EntryKind;
  checkId?: string;
  checkStatus?: CheckStatus;
  skipReason?: string;
  screenId?: string;
  screenshotId?: string;
  label?: string;
  /** Plain-words description of what this row checks, recorded at run time. */
  checkDescription?: string;
  /** The element a journey step acted on, as the resolver identified it. Old rows have none. */
  target?: ResolvedTarget;
}

export interface TranscriptStore {
  append(e: TranscriptEntry): Promise<void>;
  list(runId: string): Promise<TranscriptEntry[]>;
}

export class MemoryTranscriptStore implements TranscriptStore {
  private entries: TranscriptEntry[] = [];

  async append(e: TranscriptEntry): Promise<void> {
    this.entries.push(e);
  }

  async list(runId: string): Promise<TranscriptEntry[]> {
    return this.entries.filter((e) => e.runId === runId);
  }
}
