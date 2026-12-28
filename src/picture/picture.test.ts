import { describe, expect, it } from 'vitest';
import type { StepPicture } from '../contract/result.js';
import type { A11ySnapshot, ScreenshotImage } from '../core/driver.js';
import { encodePng } from '../review/image/raster.js';
import { decidePicture } from './decide.js';
import { fingerprintOf } from './fingerprint.js';
import { PictureKeeper, type LastKept, type Usage } from './keeper.js';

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
  const lastOf = (step: number, image: ScreenshotImage, s: A11ySnapshot) => ({ step, pictureId: `old_${String(step)}`, fingerprint: fp(image, s) });
  const same = page([button(40)]);
  const text = snap(['Total $10.00']);
  function harness(last: LastKept[], every = false) {
    const uploads: number[] = [];
    const said: Array<[number, StepPicture]> = [];
    const usage: Usage = { picturesTaken: 0, picturesKept: 0, bytesCaptured: 0, bytesUploaded: 0 };
    const keeper = new PictureKeeper(last, { keep: async ({ step }) => { uploads.push(step); return `new_${String(step)}`; } }, usage, every);
    const say = async (step: number, picture: StepPicture): Promise<void> => { said.push([step, picture]); };
    const step = (n: number, image: ScreenshotImage, failed = false) => keeper.stepEnded(failed, { step: n, image, boxes: undefined, fingerprint: every ? undefined : fp(image, text) }, say);
    return { keeper, uploads, said, usage, say, step };
  }

  it('says that an unchanged picture is the last kept one, once the next step has ended, and does not upload it', async () => {
    const h = harness([lastOf(0, same, text)]);
    await h.step(0, page([button(40)]));
    expect(h.said).toEqual([]);
    await h.step(1, page([button(700)]));
    expect(h.said).toMatchObject([[0, { kept: 'same', sameAs: 'old_0', bytes: same.bytes.byteLength }], [1, { kept: 'uploaded', pictureId: 'new_1', why: 'first' }]]);
    expect([h.uploads, h.usage.picturesKept]).toEqual([[1], 1]);
  });

  it('keeps the step before a failure, and the failed step', async () => {
    const h = harness([lastOf(0, same, text), lastOf(1, same, text)]);
    await h.step(0, same);
    await h.step(1, same, true);
    expect(h.said).toMatchObject([[0, { kept: 'uploaded', why: 'before_failure' }], [1, { kept: 'uploaded', why: 'step_failed' }]]);
  });

  it('settles the last step\'s picture at the end of the run, and one before a step that took none', async () => {
    const h = harness([lastOf(0, same, text), lastOf(2, same, text)]);
    await h.step(0, same);
    await h.keeper.stepEnded(false, undefined, h.say);
    expect(h.said).toMatchObject([[0, { kept: 'same' }]]);
    await h.step(2, same);
    await h.keeper.runEnded(h.say);
    await h.keeper.runEnded(h.say);
    expect(h.said).toMatchObject([[0, { kept: 'same' }], [2, { kept: 'same', sameAs: 'old_2' }]]);
  });

  it('that keeps every picture compares none', async () => {
    const h = harness([lastOf(0, same, text)], true);
    await h.step(0, same);
    expect(h.said).toMatchObject([[0, { kept: 'uploaded', why: 'always_kept' }]]);
  });

  it('says why a picture could not be kept', async () => {
    const said: StepPicture[] = [];
    const keeper = new PictureKeeper([], { keep: async () => { throw new Error('storage said no'); } }, { picturesTaken: 0, picturesKept: 0, bytesCaptured: 0, bytesUploaded: 0 });
    await keeper.stepEnded(false, { step: 0, image: same, boxes: undefined, fingerprint: undefined }, async (_step, p) => { said.push(p); });
    expect(said).toEqual([{ kept: 'none', reason: 'storage said no' }]);
  });
});
