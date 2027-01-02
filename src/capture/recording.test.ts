import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { unpack } from './capture.testkit.js';
import { RecordingFile } from './recording.js';

const picture = (n: number, bytes = 700): { jpeg: Uint8Array; width: number; height: number } => ({ jpeg: new Uint8Array(bytes).fill(n + 1), width: 320, height: 200 });

describe('the recording\'s file', () => {
  let dir = '';
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'hoike-rec-')); });
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); });
  const open = (maxBytes = 50_000_000): RecordingFile => new RecordingFile({ path: join(dir, 'r.tar'), maxBytes });

  it('has each frame with its time, the markers and the spans, for any tar to read', () => {
    const file = open();
    file.frame(picture(0), 120.4);
    file.mark(1, 130);
    file.frame(picture(1, 512), 2_000);
    file.span({ kind: 'sign_in', from: 3_000, to: 4_000 });
    file.frame({ ...picture(2, 1), width: 780 }, 4_000);
    file.mark(2, 4_100);
    file.span({ kind: 'held', from: 20_000, to: 99_000 });
    const r = file.finish(30_000, false)!;
    const bytes = readFileSync(r.path);
    expect(r).toMatchObject({ ms: 30_000, frames: 3, width: 320, height: 200, partial: false, bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') });
    expect(execFileSync('tar', ['-tf', r.path], { encoding: 'utf8' }).trim().split('\n')).toEqual(['frames/000001.jpg', 'frames/000002.jpg', 'frames/000003.jpg', 'index.json']);
    const { index, frames } = unpack(r);
    expect(index).toEqual({
      version: 1, ms: 30_000, markers: r.markers, spans: r.spans,
      frames: [{ file: 'frames/000001.jpg', at: 120, width: 320, height: 200 }, { file: 'frames/000002.jpg', at: 2_000, width: 320, height: 200 }, { file: 'frames/000003.jpg', at: 4_000, width: 780, height: 200 }],
    });
    expect(frames.map((f) => [f.jpeg.length, f.jpeg[0]])).toEqual([[700, 1], [512, 2], [1, 3]]);
    expect(r.markers).toEqual([{ step: 1, at: 130 }, { step: 2, at: 4_100 }]);
    expect(r.spans).toEqual([{ kind: 'sign_in', from: 3_000, to: 4_000 }, { kind: 'held', from: 20_000, to: 30_000 }]);
  });

  it('is written as the run goes', () => {
    const file = open();
    for (let i = 0; i < 20; i++) file.frame(picture(i), i * 200);
    expect(readFileSync(join(dir, 'r.tar')).length).toBe(20 * (512 + 1024));
    file.discard();
  });

  it('ends at its limit, as a part that is whole in itself, whatever fills it', () => {
    for (const fill of [
      (f: RecordingFile, i: number) => f.frame(picture(i), i * 200),
      (f: RecordingFile, i: number) => f.mark(i, i * 200),
      (f: RecordingFile, i: number) => f.span({ kind: 'sign_in', from: 1_000_000 + i * 200, to: 1_000_100 + i * 200 }),
    ]) {
      const limit = 100_000;
      const file = open(limit);
      file.frame(picture(0), 0);
      for (let i = 1; i < 3_000; i++) fill(file, i);
      const r = file.finish(9_000_000, false)!;
      expect(r.partial).toBe(true);
      expect(r.bytes).toBeLessThanOrEqual(limit);
      expect(r.bytes).toBeGreaterThan(limit / 5); // room is kept for the longest entries, and a marker's is short
      expect(r.ms).toBeLessThan(9_000_000);
      const { index } = unpack(r);
      expect(index).toMatchObject({ ms: r.ms, markers: r.markers, spans: r.spans });
      expect(index.frames).toHaveLength(r.frames);
      rmSync(r.path);
    }
  });

  it('is gone when it is given up, when there was no frame, and when not even one fits', () => {
    const given = open(); given.frame(picture(0), 0); given.discard();
    expect(readdirSync(dir)).toEqual([]);
    expect(open().finish(5_000, false)).toBeUndefined();
    expect(readdirSync(dir)).toEqual([]);
    const small = open(800); small.frame(picture(0), 0);
    expect(small.finish(5_000, false)).toBeUndefined();
    expect(existsSync(join(dir, 'r.tar'))).toBe(false);
  });
});
