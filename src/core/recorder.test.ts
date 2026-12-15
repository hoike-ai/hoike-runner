import { describe, it, expect } from 'vitest';
import { MemoryRecorder } from './recorder.js';

describe('MemoryRecorder', () => {
  it('drains only events after the given seq', async () => {
    const r = new MemoryRecorder();
    r.note({ name: 'a' });
    const first = await r.drain(0);
    expect(first.events.map((e) => e.name)).toEqual(['a']);
    r.note({ name: 'b' });
    const second = await r.drain(first.seq);
    expect(second.events.map((e) => e.name)).toEqual(['b']);
  });
});
