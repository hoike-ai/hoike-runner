import decodeJpeg, { init as initDecode } from '@jsquash/jpeg/decode.js';
import encodeJpeg, { init as initEncode } from '@jsquash/jpeg/encode.js';
import { WASM, wasm } from './assets.js';
import type { Box } from './rule.js';

/** RGBA, row by row, with nothing between rows. */
export interface Picture { data: Uint8ClampedArray; width: number; height: number }

/** Black goes this far past a field on each side: its border may be drawn softly, and JPEG carries colour into the block beside it. */
const AROUND = 4;
const BLACK = 0xff000000;

export async function loadJpeg(): Promise<void> {
  await Promise.all([initDecode({ module: await wasm(WASM.jpegDecode) }), initEncode({ module: await wasm(WASM.jpegEncode) })]);
}

export async function decode(jpeg: Uint8Array): Promise<Picture> {
  const { data, width, height } = await decodeJpeg(new Uint8Array(jpeg).buffer);
  return { data, width, height };
}

export async function encode(picture: Picture, quality: number): Promise<Uint8Array> {
  // The fast settings. `optimize_coding` stays on: the standard code table has no code for some sharp blocks, and the encoder then writes garbage for them.
  return new Uint8Array(await encodeJpeg(picture as never, { quality, progressive: false, optimize_coding: true, trellis_multipass: false }));
}

/** What a picture that is too large is tried at, one after another. */
const LOWER = [50, 30, 15] as const;

/** The JPEG, or the same picture at the best lower quality that is no larger than `most`. At the lowest it is given whatever its size. */
export async function fitted(jpeg: Uint8Array, most: number): Promise<Uint8Array> {
  if (jpeg.length <= most) return jpeg;
  const picture = await decode(jpeg);
  let made = jpeg;
  for (const quality of LOWER) {
    made = await encode(picture, quality);
    if (made.length <= most) break;
  }
  return made;
}

/** Its header says it, so a picture with nothing to black out is never decoded. */
export function sizeOf(jpeg: Uint8Array): { width: number; height: number } {
  const b = Buffer.from(jpeg.buffer, jpeg.byteOffset, jpeg.byteLength);
  for (let at = 2; b.length > 3 && b.readUInt16BE(0) === 0xffd8 && at + 9 <= b.length;) {
    const marker = b[at + 1]!;
    if (b[at] !== 0xff) break;
    if (marker === 0xff) { at++; continue; } // filling
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) return { width: b.readUInt16BE(at + 7), height: b.readUInt16BE(at + 5) };
    at += 2 + b.readUInt16BE(at + 2);
  }
  throw new Error('not a JPEG');
}

const words = (p: Picture): Uint32Array => new Uint32Array(p.data.buffer, p.data.byteOffset, p.width * p.height);

/** `scale`: pixels of the picture for one of the screen's. */
export function blackOut(picture: Picture, boxes: readonly Box[], scale: number): void {
  const pixels = words(picture);
  const { width, height } = picture;
  for (const b of boxes) {
    const left = Math.max(0, Math.floor(b.x * scale) - AROUND);
    const right = Math.min(width, Math.ceil((b.x + b.width) * scale) + AROUND);
    const bottom = Math.min(height, Math.ceil((b.y + b.height) * scale) + AROUND);
    if (right <= left) continue;
    for (let y = Math.max(0, Math.floor(b.y * scale) - AROUND); y < bottom; y++) pixels.fill(BLACK, y * width + left, y * width + right);
  }
}
