import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { JobOf, RecordingOutcome } from '../contract/index.js';
import { startFilm } from '../serve/film.js';
import { Camera } from './camera.js';
import type { FromWorker, ToWorker } from './messages.js';
import { encode, loadJpeg } from './pixels.js';

// A film that breaks under way, through the real `Camera`. The worker is played in this thread, so that the camera's `turn` can be made to throw.

vi.mock('node:worker_threads', async (original) => {
  const { EventEmitter } = await import('node:events');
  const { Camera: Real } = await import('./camera.js');
  class Worker extends EventEmitter {
    private camera: Camera | undefined;
    readonly stderr = { resume: () => undefined };
    postMessage(m: ToWorker): void {
      if (m.kind !== 'start') { this.camera?.hear(m); return; }
      this.camera = new Real(m.options, m.secrets, (out: FromWorker) => { queueMicrotask(() => this.emit('message', out)); });
      void this.camera.run();
    }
    async terminate(): Promise<number> { return 0; }
  }
  return { ...await original<typeof import('node:worker_threads')>(), Worker };
});

interface Inside { send(drawn: { data: string; at: number; ack: number; deviceWidth: number }, boxes: []): Promise<void> }

describe('a camera that breaks while it films', () => {
  let dir = '';
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'hoike-camera-')); });
  afterEach(() => { vi.restoreAllMocks(); rmSync(dir, { recursive: true, force: true }); });

  const breaks = (first: (camera: Inside) => Promise<void>): void => {
    vi.spyOn(Camera.prototype as unknown as { turn(): Promise<void> }, 'turn').mockImplementation(async function (this: unknown) {
      await first(this as Inside);
      throw new TypeError('the page says hunter2');
    });
  };
  const run = async (): Promise<{ recording: RecordingOutcome; lines: string[] }> => {
    const lines: string[] = [];
    const film = await startFilm({ work: { steps: [] } } as unknown as JobOf<'journey'>, { fps: 5, maxBytes: 1_000_000 }, {
      watchFront: () => ({ again: () => undefined, stop: () => undefined }), secrets: () => [], dir,
      run: { signal: new AbortController().signal, sendRecording: async () => 'rec_1' }, log: (line) => lines.push(line),
    });
    const { recording } = await film.finish();
    await film.discard();
    return { recording, lines };
  };

  it('with no frame yet: the run says capture_failed, and the log has the error’s type alone', async () => {
    breaks(async () => undefined);
    expect(await run()).toEqual({ recording: { kept: false, reason: 'capture_failed' }, lines: ['no recording of this run: capture_failed: it broke while filming: TypeError'] });
  });

  it('with frames: the recording is kept, and is partial', async () => {
    await loadJpeg();
    const jpeg = await encode({ data: new Uint8ClampedArray(8 * 8 * 4).fill(255), width: 8, height: 8 }, 70);
    breaks((camera) => camera.send({ data: Buffer.from(jpeg).toString('base64'), at: Date.now(), ack: 1, deviceWidth: 8 }, []));
    expect((await run()).recording).toMatchObject({ kept: true, recordingId: 'rec_1', partial: true });
  });
});
