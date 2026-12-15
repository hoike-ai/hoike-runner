import { describe, it, expect } from 'vitest';
import { MemoryTranscriptStore, type TranscriptEntry } from './transcript.js';

const entry = (runId: string, id: string): TranscriptEntry => ({
  runId, expectationId: id, verdict: 'pass',
  event: { kind: 'click' }, observedSig: 'sig-home', diffs: [], ts: 1,
});

describe('MemoryTranscriptStore', () => {
  it('appends and lists by runId in order', async () => {
    const t = new MemoryTranscriptStore();
    await t.append(entry('r1', 'a'));
    await t.append(entry('r1', 'b'));
    await t.append(entry('r2', 'c'));
    const r1 = await t.list('r1');
    expect(r1.map((e) => e.expectationId)).toEqual(['a', 'b']);
    expect((await t.list('r2')).length).toBe(1);
  });
});
