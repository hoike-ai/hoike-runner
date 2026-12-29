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

export type TakenPicture = { image: ScreenshotImage; boxes?: PictureBoxes } | { error: string };

/** Takes the picture of the page, and where its elements are when `boxes` is asked for. Evidence only: it never throws, and says why there is none. */
export async function takePicture(driver: BrowserDriver, snapshot: A11ySnapshot, opts: { boxes: boolean }): Promise<TakenPicture> {
  if (!driver.screenshot) return { error: 'driver does not support screenshots' };
  try {
    const image = await driver.screenshot();
    const boxes = opts.boxes ? await readBoxes(driver, snapshot) : undefined;
    return { image, ...(boxes ? { boxes } : {}) };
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
