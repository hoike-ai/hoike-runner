import { describe, expect, it } from 'vitest';
import type { JobEvent, StepEvent } from '../contract/result.js';
import type { A11ySnapshot, ScreenshotImage } from '../core/driver.js';
import { encodePng } from '../review/image/raster.js';
import { decidePicture } from './decide.js';
import { fingerprintOf } from './fingerprint.js';
import { PictureKeeper, type Usage } from './keeper.js';

// The five cases of unit M2: a color-only change, a small text change, a moved button, a ticking clock, and a failed step (the step before it is kept).

// A real viewport: the blocks are 80 by 50 pixels, which is what makes a small ticking clock too little to count.
const W = 1280;
const H = 800;
type Rect = { x: number; y: number; w: number; h: number; rgb: [number, number, number] };

/** A white page with rectangles drawn on it. */
function page(rects: Rect[]): ScreenshotImage {
  const data = new Uint8Array(W * H * 4).fill(255);
  for (const r of rects) {
    for (let y = r.y; y < r.y + r.h; y++) for (let x = r.x; x < r.x + r.w; x++) data.set([...r.rgb, 255], (y * W + x) * 4);
  }
  return { bytes: encodePng({ width: W, height: H, data }), contentType: 'image/png', width: W, height: H };
}
const button = (x: number, rgb: [number, number, number] = [30, 90, 200]): Rect => ({ x, y: 300, w: 120, h: 40, rgb });
const snap = (text: string[], sig = 'sig-a'): A11ySnapshot => ({ url: 'http://app/pay', sig, elements: [], text: text.map((t) => ({ text: t, region: [] })) });
const fp = (image: ScreenshotImage, s: A11ySnapshot) => fingerprintOf(image, s)!;

describe('decidePicture', () => {
  const base = fp(page([button(40)]), snap(['Total $10.00']));

  it('keeps the first picture for a step', () => {
    expect(decidePicture({ failed: false, last: undefined, now: base })).toEqual({ keep: true, why: 'first' });
  });
  it('drops a picture that matches the last kept one', () => {
    expect(decidePicture({ failed: false, last: base, now: fp(page([button(40)]), snap(['Total $10.00'])) })).toEqual({ keep: false, why: 'unchanged' });
  });
  it('keeps a color-only change', () => {
    const now = fp(page([button(40, [200, 40, 40])]), snap(['Total $10.00']));
    expect(decidePicture({ failed: false, last: base, now })).toEqual({ keep: true, why: 'pixels_changed' });
  });
  it('keeps a small text change: $10.00 to $100.00 moves almost no pixels', () => {
    const now = fp(page([button(40)]), snap(['Total $100.00']));
    expect(decidePicture({ failed: false, last: base, now })).toEqual({ keep: true, why: 'text_changed' });
  });
  it('keeps a moved button', () => {
    const now = fp(page([button(700)]), snap(['Total $10.00']));
    expect(decidePicture({ failed: false, last: base, now })).toEqual({ keep: true, why: 'pixels_changed' });
  });
  it('drops a ticking clock: the time is not compared, and a few digits move no block', () => {
    const a = fp(page([button(40), { x: 1100, y: 10, w: 70, h: 12, rgb: [20, 20, 20] }]), snap(['Total $10.00', 'Now 10:41:07 AM']));
    const b = fp(page([button(40), { x: 1104, y: 10, w: 62, h: 12, rgb: [20, 20, 20] }]), snap(['Total $10.00', 'Now 10:41:08 AM']));
    expect(decidePicture({ failed: false, last: a, now: b })).toEqual({ keep: false, why: 'unchanged' });
  });
  it('keeps a changed page structure', () => {
    const now = fp(page([button(40)]), snap(['Total $10.00'], 'sig-b'));
    expect(decidePicture({ failed: false, last: base, now })).toEqual({ keep: true, why: 'structure_changed' });
  });
  it('keeps a failed step even when nothing changed, and a picture it cannot read', () => {
    expect(decidePicture({ failed: true, last: base, now: base })).toEqual({ keep: true, why: 'step_failed' });
    expect(decidePicture({ failed: false, last: base, now: undefined })).toEqual({ keep: true, why: 'always_kept' });
  });
  it('compares with the last KEPT picture, so a slow drift adds up', () => {
    const step = (n: number) => fp(page([button(40, [30 + n * 7, 90, 200])]), snap(['Total $10.00']));
    expect(decidePicture({ failed: false, last: step(0), now: step(1) }).keep).toBe(false);
    expect(decidePicture({ failed: false, last: step(0), now: step(3) }).keep).toBe(true);
  });
});

describe('PictureKeeper', () => {
  const stepEvent = (step: number, status: 'pass' | 'fail'): StepEvent => ({ contract: 1, jobId: 'job', type: 'step', step, status } as unknown as StepEvent);
  function harness(mode: 'shadow' | 'on', last: ReturnType<typeof lastOf>) {
    const kept: number[] = [];
    const usage: Usage = { picturesTaken: 0, picturesKept: 0, bytesCaptured: 0, bytesUploaded: 0 };
    const keeper = new PictureKeeper({ mode, last }, { keep: async ({ step }) => { kept.push(step); return `pic_${String(step)}_${String(kept.length)}`; } }, usage);
    const sent: JobEvent[] = [];
    const emit = async (e: JobEvent): Promise<void> => { sent.push(e); };
    /** One step as the runner does it: take, decide, send. */
    const run = async (step: number, status: 'pass' | 'fail', image: ScreenshotImage, s: A11ySnapshot) => {
      const settled = await keeper.settle({ step, image, boxes: undefined, fingerprint: fingerprintOf(image, s) }, status === 'fail');
      const event = stepEvent(step, status);
      if ('held' in settled) await keeper.send(event, emit, settled.held);
      else await keeper.send({ ...event, picture: settled.picture } as JobEvent, emit);
    };
    return { keeper, sent, kept, run, usage };
  }
  const lastOf = (step: number, image: ScreenshotImage, s: A11ySnapshot) => [{ step, pictureId: 'pic_old', fingerprint: fp(image, s) }];
  const pictureOf = (e: JobEvent | undefined) => (e as StepEvent | undefined)?.picture;
  const same = page([button(40)]);
  const text = snap(['Total $10.00']);

  it('on: an unchanged picture is "same as" the last kept one and is not uploaded; events stay in order', async () => {
    const h = harness('on', lastOf(0, same, text));
    await h.run(0, 'pass', page([button(40)]), text);
    expect(h.sent).toHaveLength(0); // held for the next step
    await h.run(1, 'pass', page([button(700)]), text);
    expect(h.sent.map((e) => (e as StepEvent).step)).toEqual([0, 1]);
    expect(pictureOf(h.sent[0])).toMatchObject({ kept: 'same', sameAs: 'pic_old' });
    expect(pictureOf(h.sent[1])).toMatchObject({ kept: 'uploaded', why: 'first' });
    expect(h.kept).toEqual([1]);
    expect(h.usage).toMatchObject({ picturesKept: 1 });
  });

  it('on: the step before a failure is kept, and the failed step is too', async () => {
    const h = harness('on', [...lastOf(0, same, text), { step: 1, pictureId: 'pic_old1', fingerprint: fp(same, text) }]);
    await h.run(0, 'pass', page([button(40)]), text);
    await h.run(1, 'fail', page([button(40)]), text);
    expect(pictureOf(h.sent[0])).toMatchObject({ kept: 'uploaded', why: 'before_failure' });
    expect(pictureOf(h.sent[1])).toMatchObject({ kept: 'uploaded', why: 'step_failed' });
    expect([...h.kept].sort()).toEqual([0, 1]);
  });

  it('on: a picture held at the end of the job is "same as", and finished still arrives after it', async () => {
    const h = harness('on', lastOf(0, same, text));
    await h.run(0, 'pass', page([button(40)]), text);
    await h.keeper.send({ contract: 1, jobId: 'job', type: 'finished' } as unknown as JobEvent, async (e) => { h.sent.push(e); });
    expect(h.sent.map((e) => e.type)).toEqual(['step', 'finished']);
    expect(pictureOf(h.sent[0])).toMatchObject({ kept: 'same' });
  });

  it('shadow: every picture is kept, and the event says what the rule decided', async () => {
    const h = harness('shadow', lastOf(0, same, text));
    await h.run(0, 'pass', page([button(40)]), text);
    expect(h.sent).toHaveLength(1);
    expect(pictureOf(h.sent[0])).toMatchObject({ kept: 'uploaded', why: 'unchanged', wouldDrop: true });
    expect(h.kept).toEqual([0]);
  });

  it('shadow: a picture the rule would keep says why, without wouldDrop', async () => {
    const h = harness('shadow', lastOf(0, same, text));
    await h.run(0, 'pass', page([button(40, [200, 40, 40])]), text);
    const p = pictureOf(h.sent[0]);
    expect(p).toMatchObject({ kept: 'uploaded', why: 'pixels_changed' });
    expect(p).not.toHaveProperty('wouldDrop');
    expect(p).toHaveProperty('fingerprint');
  });
});
