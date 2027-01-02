import { describe, expect, it } from 'vitest';
import { blackOut, decode, encode, fitted, loadJpeg, sizeOf, type Picture } from './pixels.js';

function flat(width: number, height: number): Picture {
  const data = new Uint8ClampedArray(width * height * 4);
  new Uint32Array(data.buffer).fill(0xff2a2a2a);
  return { data, width, height };
}

describe('a picture', () => {
  const at = (p: Picture, x: number, y: number): number[] => [...p.data.subarray((y * p.width + x) * 4, (y * p.width + x) * 4 + 3)];

  it('has its boxes blacked at its own scale, a little past their edges, and nothing else', async () => {
    await loadJpeg();
    const p = flat(200, 100);
    p.data.fill(255);
    blackOut(p, [{ x: 10, y: 10, width: 20, height: 10 }, { x: -50, y: 90, width: 60, height: 500 }], 2);
    const back = await decode(await encode(p, 90));
    for (const [x, y] of [[20, 20], [59, 39], [17, 17], [62, 42]] as const) expect(Math.max(...at(p, x, y))).toBe(0);
    expect(at(p, 70, 30)).toEqual([255, 255, 255]);
    expect(Math.max(...at(back, 40, 30))).toBeLessThan(20);
    expect(Math.min(...at(back, 100, 60))).toBeGreaterThan(235);
  });
});

it('the size of a JPEG is read from its header, and what is no JPEG has none', async () => {
  await loadJpeg();
  const jpeg = await encode(flat(321, 200), 70);
  expect(sizeOf(jpeg)).toEqual({ width: 321, height: 200 });
  // Another program's: an APP0 piece and a comment before the frame's own.
  expect(sizeOf(Uint8Array.of(0xff, 0xd8, 0xff, 0xe0, 0, 4, 0xff, 0xc0, 0xff, 0xff, 0xfe, 0, 3, 7, 0xff, 0xc2, 0, 11, 8, 3, 32, 5, 0, 1, 1, 17, 0))).toEqual({ width: 1280, height: 800 });
  for (const bad of [new Uint8Array(), Uint8Array.of(0x89, 0x50, 0x4e, 0x47), jpeg.subarray(0, 12)]) expect(() => sizeOf(bad)).toThrow();
});

it('a JPEG that is too large is made again at a lower quality, with its size in pixels; one that fits is left as it is', async () => {
  await loadJpeg();
  const noisy = flat(320, 320);
  let seed = 7;
  for (let i = 0; i < noisy.data.length; i++) if (i % 4 !== 3) noisy.data[i] = (seed = (Math.imul(seed, 1103515245) + 12345) >>> 0) >>> 24;
  const jpeg = await encode(noisy, 70);
  expect(await fitted(jpeg, jpeg.length)).toBe(jpeg);
  const smaller = await fitted(jpeg, jpeg.length - 1);
  expect(smaller.length).toBeLessThan(jpeg.length);
  expect(sizeOf(smaller)).toEqual({ width: 320, height: 320 });
  // What can't be made small enough still comes, as small as it gets.
  expect((await fitted(jpeg, 10)).length).toBeLessThan(smaller.length);
}, 20_000);

it('a JPEG of sharp black and white is the picture it was made of, in every block', async () => {
  await loadJpeg();
  let seed = 7;
  for (let dots = 5; dots < 30; dots += 4) {
    const picture = flat(320, 320);
    picture.data.fill(255);
    for (let i = 0; i < 320 * 320; i++) {
      seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
      if ((seed >>> 16) % 30 < dots) picture.data.fill(0, i * 4, i * 4 + 3);
    }
    const back = await decode(await encode(picture, 70));
    let off = 0;
    for (let i = 0; i < back.data.length; i++) off += Math.abs(back.data[i]! - picture.data[i]!);
    expect(off / back.data.length, `${String(dots)} of 30 dark`).toBeLessThan(30);
  }
}, 20_000);
