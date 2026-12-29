import { createHash } from 'node:crypto';
import type { FinishedEvent, PendingPicture, StepPicture } from '../contract/result.js';
import type { A11ySnapshot, Box, BrowserDriver, ScreenshotImage } from '../core/driver.js';
import { identify } from '../screens/identity.js';
import { plainError } from '../steps/plain-error.js';

export interface PictureBoxes {
  byIdentity: Record<string, Box>;
  /** What the boxes are in, in CSS pixels. */
  viewport: { width: number; height: number };
  /** Identities the page does not show where their box says. */
  hidden: string[];
}

/** A picture of the page, and when it was taken. */
export interface TakenPicture { image: ScreenshotImage; takenAt: number; boxes?: PictureBoxes }

/** What a picture is kept as: the id that events name it by, and whether its bytes were sent. They are not when Hoʻike has a picture of exactly these bytes (the same SHA-256). */
export interface KeptPicture { pictureId: string; sent: boolean }

/** Where pictures go. */
export interface PictureSink {
  keep(picture: { step: number; image: ScreenshotImage; sha256: string; takenAt: number }): Promise<KeptPicture>;
}

export const sha256Of = (image: ScreenshotImage): string => createHash('sha256').update(image.bytes).digest('hex');

/** Where things are on a picture, as an event says it. */
function shownOn({ image, boxes }: TakenPicture): Omit<PendingPicture, 'kept'> {
  return {
    ...(image.width !== undefined && image.height !== undefined ? { image: { width: image.width, height: image.height } } : {}),
    ...(boxes ? { viewport: boxes.viewport, boxes: boxes.byIdentity, ...(boxes.hidden.length > 0 ? { hidden: boxes.hidden } : {}) } : {}),
  };
}

/** What a step's result says of its picture before it is kept. */
export const pendingOf = (taken: TakenPicture): PendingPicture => ({ kept: 'pending', ...shownOn(taken) });

/** Takes the picture of the page and counts it. Evidence only: it never throws. */
export async function takeCounted(driver: BrowserDriver, snapshot: A11ySnapshot, boxes: boolean, usage: FinishedEvent['usage']): Promise<TakenPicture | Extract<StepPicture, { kept: 'none' }>> {
  const taken = await takePicture(driver, snapshot, { boxes });
  if ('error' in taken) return { kept: 'none', reason: taken.error };
  usage.picturesTaken++;
  usage.bytesCaptured += taken.image.bytes.byteLength;
  return taken;
}

/** Keeps a picture, whatever is on it, and says what became of it. `said`: the step's result already told where things are on it. */
export async function keepPicture(sink: PictureSink, step: number, taken: TakenPicture, usage: FinishedEvent['usage'], said = false): Promise<StepPicture> {
  const { image, takenAt } = taken;
  const bytes = image.bytes.byteLength;
  const sha256 = sha256Of(image);
  let kept: KeptPicture;
  try {
    kept = await sink.keep({ step, image, sha256, takenAt });
  } catch (err) {
    return { kept: 'none', reason: err instanceof Error ? err.message : String(err) };
  }
  if (kept.sent) {
    usage.picturesKept++;
    usage.bytesUploaded += bytes;
  }
  return { kept: 'stored', pictureId: kept.pictureId, sha256, bytes, ...(said ? {} : shownOn(taken)) };
}

/** Takes the picture of the page, and where its elements are when `boxes` is asked for. Evidence only: it never throws, and says why there is none. */
export async function takePicture(driver: BrowserDriver, snapshot: A11ySnapshot, opts: { boxes: boolean }): Promise<TakenPicture | { error: string }> {
  if (!driver.screenshot) return { error: 'driver does not support screenshots' };
  try {
    const image = await driver.screenshot();
    const takenAt = Date.now();
    const boxes = opts.boxes ? await readBoxes(driver, snapshot) : undefined;
    return { image, takenAt, ...(boxes ? { boxes } : {}) };
  } catch (err) {
    return { error: plainError(err) };
  }
}

/**
 * Boxes by identity. Kept only when every one is still the element the snapshot says it is (same ref, role and name): if anything disagrees, the page moved between the two
 * reads and ALL are dropped. A failure or a missing capability just means no boxes.
 */
async function readBoxes(driver: BrowserDriver, snapshot: A11ySnapshot): Promise<PictureBoxes | undefined> {
  if (!driver.elementBoxes) return undefined;
  try {
    const got = await driver.elementBoxes();
    const byRef = new Map(identify(snapshot.elements).map((e) => [e.ref, e]));
    const byIdentity: Record<string, Box> = {};
    const hidden: string[] = [];
    for (const [ref, a] of Object.entries(got.byRef)) {
      const el = byRef.get(ref);
      if (!el || el.role !== a.role || (el.name ?? '') !== (a.name ?? '')) return undefined;
      if (a.box.width > 0 && a.box.height > 0) byIdentity[el.identity] = a.box;
      if (a.hidden === true) hidden.push(el.identity);
    }
    return Object.keys(byIdentity).length > 0 ? { byIdentity, viewport: got.viewport, hidden } : undefined;
  } catch {
    return undefined;
  }
}
