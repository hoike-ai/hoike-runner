import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { Worker } from 'node:worker_threads';
import { PNG } from 'pngjs';
import type { PictureFingerprint } from '../contract/shared.js';
import type { A11ySnapshot, ScreenshotImage } from '../core/driver.js';

// M2 (keep a picture only when it matters): a small summary of a picture, enough to tell whether the next one differs.
// Average color over a grid of blocks (it sees a color or layout change that the page signature, which ignores styling, cannot), a checksum of the visible text
// (a $10.00 to $100.00 change moves almost no pixels), and the page signature. The text itself is never in it.

/** Bump when anything below changes what it says: fingerprints of different methods are never compared. */
export const FINGERPRINT_METHOD = 1;
export const GRID = { columns: 16, rows: 16 } as const;

/** A block counts as changed when its average color moved this far (0 to 255) in any channel. A one-line clock moves a block of a full screen by less. */
export const BLOCK_THRESHOLD = 12;

/** Times of day and "N seconds ago" are what a page changes by itself, so they are left out of the text that is compared. Every other number counts. */
const VOLATILE: RegExp[] = [
  /\b\d{1,2}:\d{2}(?::\d{2})?(?:\.\d+)?\s?(?:am|pm)?\b/gi,
  /\b(?:in\s+)?\d+\s+(?:seconds?|secs?|minutes?|mins?)\s*(?:ago)?\b/gi,
  /\b(?:just now|a moment ago)\b/gi,
];

/** What the page's visible text is, for comparing: the same words in the same order, without the times that tick. Case and spacing are kept (they are visible). */
export function comparableText(snapshot: A11ySnapshot): string {
  const lines = snapshot.text !== undefined && snapshot.text.length > 0
    ? snapshot.text.map((l) => l.text)
    : snapshot.elements.map((e) => e.name ?? '').filter((n) => n.length > 0);
  return lines.map((l) => VOLATILE.reduce((s, re) => s.replace(re, '~'), l).replace(/\s+/g, ' ').trim()).filter((l) => l.length > 0).join('\n');
}

/**
 * The pixel half of a fingerprint: width, height and the average color of each block. Self-contained on purpose (it takes the PNG reader as an argument and
 * touches nothing else), so the worker thread can run this same function's source.
 */
export function blockColorsOf(PNGReader: { sync: { read(b: Buffer): { width: number; height: number; data: Uint8Array | Buffer } } }, bytes: Uint8Array, columns: number, rows: number): { width: number; height: number; colors: string } | undefined {
  const png = PNGReader.sync.read(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength));
  const { width, height, data } = png;
  if (width < 1 || height < 1) return undefined;
  const sums = new Float64Array(columns * rows * 3);
  const counts = new Uint32Array(columns * rows);
  for (let y = 0; y < height; y++) {
    const row = Math.min(rows - 1, Math.floor((y * rows) / height));
    for (let x = 0; x < width; x++) {
      const block = row * columns + Math.min(columns - 1, Math.floor((x * columns) / width));
      const p = (y * width + x) * 4;
      // A transparent pixel is read as white, as a viewer draws it.
      const a = data[p + 3]! / 255;
      for (let c = 0; c < 3; c++) sums[block * 3 + c]! += data[p + c]! * a + 255 * (1 - a);
      counts[block]!++;
    }
  }
  let colors = '';
  for (let b = 0; b < columns * rows; b++) {
    for (let c = 0; c < 3; c++) colors += Math.round(counts[b]! > 0 ? sums[b * 3 + c]! / counts[b]! : 255).toString(16).padStart(2, '0');
  }
  return { width, height, colors };
}

function assemble(px: { width: number; height: number; colors: string }, snapshot: A11ySnapshot): PictureFingerprint {
  const { columns, rows } = GRID;
  return { method: FINGERPRINT_METHOD, image: { width: px.width, height: px.height }, columns, rows, colors: px.colors, text: createHash('sha256').update(comparableText(snapshot)).digest('hex'), sig: snapshot.sig };
}

/**
 * The picture's fingerprint, or undefined when the bytes cannot be read as a PNG (a JPEG, or damage): a picture with no fingerprint is always kept.
 * Never throws. Decoding runs on the calling thread; a long-lived server uses `fingerprintOffThread`.
 */
export function fingerprintOf(image: ScreenshotImage, snapshot: A11ySnapshot): PictureFingerprint | undefined {
  if (image.contentType !== 'image/png') return undefined;
  try {
    const px = blockColorsOf(PNG, image.bytes, GRID.columns, GRID.rows);
    return px === undefined ? undefined : assemble(px, snapshot);
  } catch {
    return undefined;
  }
}

// One worker thread, started when the first picture needs it, decodes for everyone: a 1179 by 2556 picture takes about 90 ms, and the server's
// main thread must not wait that long on every step. Any trouble with the worker (it cannot start, it dies) reads as "no fingerprint": the picture is kept.
const workerSource = `
const { parentPort, workerData } = require('node:worker_threads');
const { PNG } = require(workerData.pngjs);
const blockColorsOf = ${blockColorsOf.toString()};
parentPort.on('message', ({ id, bytes, columns, rows }) => {
  try { parentPort.postMessage({ id, px: blockColorsOf(PNG, bytes, columns, rows) }); }
  catch { parentPort.postMessage({ id, px: undefined }); }
});`;

type BlockColors = { width: number; height: number; colors: string } | undefined;
/** A worker and the requests it was given: they end with it, and never with another. */
interface Decoder { worker: Worker; pending: Map<number, (px: BlockColors) => void> }
let decoder: Decoder | undefined;
let nextId = 1;

function startDecoder(): Decoder {
  const worker = new Worker(workerSource, { eval: true, workerData: { pngjs: createRequire(import.meta.url).resolve('pngjs') } });
  const pending: Decoder['pending'] = new Map();
  const started: Decoder = { worker, pending };
  worker.on('message', (m: { id: number; px: BlockColors }) => {
    pending.get(m.id)?.(m.px);
    pending.delete(m.id);
    if (pending.size === 0) worker.unref();
  });
  // Called twice for a worker that fails: at the error, and when it exits, which may be after another has taken over.
  const gone = (): void => {
    if (decoder === started) decoder = undefined;
    for (const resolve of pending.values()) resolve(undefined);
    pending.clear();
  };
  worker.on('error', gone);
  worker.on('exit', gone);
  // After the listeners: adding one for messages holds the process open again. It is held only while a picture is being decoded.
  worker.unref();
  return started;
}

/** Same answer as `fingerprintOf`, with the decoding on a worker thread. Never throws. */
export async function fingerprintOffThread(image: ScreenshotImage, snapshot: A11ySnapshot): Promise<PictureFingerprint | undefined> {
  if (image.contentType !== 'image/png') return undefined;
  try {
    const { worker, pending } = decoder ??= startDecoder();
    const id = nextId++;
    const px = await new Promise<BlockColors>((resolve) => {
      pending.set(id, resolve);
      worker.ref();
      // A copy: the picture's own bytes are still needed to keep it.
      worker.postMessage({ id, bytes: Uint8Array.from(image.bytes), columns: GRID.columns, rows: GRID.rows });
    });
    return px === undefined ? undefined : assemble(px, snapshot);
  } catch {
    return undefined;
  }
}

/** How many blocks differ by more than the threshold. Undefined: the two cannot be compared (another method, size or grid). */
export function changedBlocks(a: PictureFingerprint, b: PictureFingerprint, threshold: number = BLOCK_THRESHOLD): number | undefined {
  if (a.method !== b.method || a.columns !== b.columns || a.rows !== b.rows || a.image.width !== b.image.width || a.image.height !== b.image.height) return undefined;
  let changed = 0;
  for (let i = 0; i < a.columns * a.rows; i++) {
    for (let c = 0; c < 3; c++) {
      const at = i * 6 + c * 2;
      if (Math.abs(parseInt(a.colors.slice(at, at + 2), 16) - parseInt(b.colors.slice(at, at + 2), 16)) > threshold) { changed++; break; }
    }
  }
  return changed;
}
