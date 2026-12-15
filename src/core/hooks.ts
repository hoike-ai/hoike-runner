/** App-agnostic test-hooks contract (spec §3 adapter.hooks).
 *  NOTE: `timeTravel` from the spec is intentionally omitted — the example
 *  staging hook family does not expose it. Adding a
 *  throwing stub would violate the no-mocks rule; it is simply not in v1. */

export interface RecordedEvent {
  id: number;
  name: string;
  props?: Record<string, unknown>;
}

export interface RecordedEmail {
  id: number;
  templateKey?: string;
  to: string;
  subject: string;
}

export interface TestHooks {
  runScheduler(name: string): Promise<{ fired: number }>;
  drainEvents(since?: number): Promise<RecordedEvent[]>;
  drainEmails(since?: number): Promise<RecordedEmail[]>;
  clearRecorder(): Promise<void>;
}
