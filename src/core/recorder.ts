import type { EmittedEvent } from './types.js';

export interface Recorder {
  note(e: EmittedEvent): void;
  drain(sinceSeq: number): Promise<{ seq: number; events: EmittedEvent[] }>;
}

export class MemoryRecorder implements Recorder {
  private log: EmittedEvent[] = [];

  note(e: EmittedEvent): void {
    this.log.push(e);
  }

  async drain(sinceSeq: number): Promise<{ seq: number; events: EmittedEvent[] }> {
    return { seq: this.log.length, events: this.log.slice(sinceSeq) };
  }
}
