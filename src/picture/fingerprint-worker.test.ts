import { execFile } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { A11ySnapshot, ScreenshotImage } from '../core/driver.js';
import { encodePng } from '../review/image/raster.js';
import { fingerprintOf, fingerprintOffThread } from './fingerprint.js';

// Decoding a picture on the server's main thread cost every request 34 to 94 ms. The worker's answer must be the same as the inline one.
const W = 320;
const H = 200;
const image = (): ScreenshotImage => {
  const data = new Uint8Array(W * H * 4).fill(255);
  for (let y = 40; y < 90; y++) for (let x = 20; x < 160; x++) data.set([30, 90, 200, 255], (y * W + x) * 4);
  return { bytes: encodePng({ width: W, height: H, data }), contentType: 'image/png', width: W, height: H };
};
const snap: A11ySnapshot = { url: 'http://app/pay', sig: 'sig-a', elements: [], text: [{ text: 'Total $10.00', region: [] }] };

describe('fingerprintOffThread', () => {
  it('says what the inline fingerprint says, and leaves the picture bytes alone', async () => {
    const img = image();
    const before = Buffer.from(img.bytes).toString('hex');
    expect(await fingerprintOffThread(img, snap)).toEqual(fingerprintOf(img, snap));
    expect(Buffer.from(img.bytes).toString('hex')).toBe(before);
  });
  it('lets the main thread run while a picture decodes', async () => {
    const big = (): ScreenshotImage => {
      const w = 1179, h = 2556;
      return { bytes: encodePng({ width: w, height: h, data: new Uint8Array(w * h * 4).fill(200) }), contentType: 'image/png', width: w, height: h };
    };
    const img = big();
    const started = fingerprintOffThread(img, snap);
    let ticks = 0;
    const timer = setInterval(() => { ticks++; }, 1);
    await started;
    clearInterval(timer);
    expect(ticks).toBeGreaterThan(0);
  });
  it('gives no fingerprint for bytes that are not a PNG, and keeps working afterwards', async () => {
    expect(await fingerprintOffThread({ bytes: new Uint8Array([1, 2, 3]), contentType: 'image/png' }, snap)).toBeUndefined();
    expect(await fingerprintOffThread({ bytes: new Uint8Array([1]), contentType: 'image/jpeg' }, snap)).toBeUndefined();
    expect(await fingerprintOffThread(image(), snap)).toBeDefined();
  });
});

describe('the worker thread itself', () => {
  afterEach(() => { vi.doUnmock('node:worker_threads'); vi.resetModules(); });

  it('does not keep a process alive once it has answered, and is waited for until then', async () => {
    const png = Buffer.from(image().bytes).toString('base64');
    const script = `
      import { fingerprintOffThread } from ${JSON.stringify(new URL('./fingerprint.ts', import.meta.url).href)};
      const image = { bytes: new Uint8Array(Buffer.from('${png}', 'base64')), contentType: 'image/png' };
      const got = await fingerprintOffThread(image, { url: 'http://app/pay', sig: 'sig-a', elements: [] });
      console.log(got === undefined ? 'none' : 'answered');`;
    const dir = await mkdtemp(join(tmpdir(), 'hoike-fingerprint-'));
    try {
      // A file: the worker takes over its parent's flags, so one for inline code would break it.
      await writeFile(join(dir, 'once.mts'), script);
      const { stdout } = await promisify(execFile)(process.execPath, ['--import', 'tsx', join(dir, 'once.mts')], { cwd: fileURLToPath(new URL('../../', import.meta.url)), timeout: 15_000 });
      expect(stdout.trim()).toBe('answered');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 20_000);

  it('a worker that fails and then exits gives up its own requests only, not those of the one that took over', async () => {
    class FakeWorker extends EventEmitter {
      static made: FakeWorker[] = [];
      asked: number[] = [];
      constructor() { super(); FakeWorker.made.push(this); }
      postMessage(m: { id: number }): void { this.asked.push(m.id); }
      ref(): void { /* nothing to hold */ }
      unref(): void { /* nothing to let go */ }
    }
    vi.resetModules();
    vi.doMock('node:worker_threads', () => ({ Worker: FakeWorker }));
    const fresh = await import('./fingerprint.js');
    const first = fresh.fingerprintOffThread(image(), snap);
    const [a] = FakeWorker.made;
    a!.emit('error', new Error('out of memory'));
    expect(await first).toBeUndefined();
    const second = fresh.fingerprintOffThread(image(), snap);
    const b = FakeWorker.made[1]!;
    a!.emit('exit', 1);
    b.emit('message', { id: b.asked[0], px: { width: 1, height: 1, colors: 'ffffff' } });
    expect(await second).toMatchObject({ colors: 'ffffff' });
    expect(FakeWorker.made).toHaveLength(2);
  });
});
