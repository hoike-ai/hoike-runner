import type { A11ySnapshot, BrowserDriver } from '../../core/driver.js';
import { identify } from '../../screens/identity.js';
import type { CaptureElement } from '../contracts/capture.js';
import { scrubPageText } from './map-result.js';

// The page's elements as a capture keeps them: the snapshot's identity (`button "Save" in main`) with its box, in document coordinates, so the
// observations the bundle reports can be tied to the element a reviewer sees in the snapshot.

/**
 * `offsetY` is how far the page is scrolled when the boxes are read (the driver's boxes are relative to the viewport): a capture scrolls to the top first
 * and passes 0, a live session reads the page where it is and passes its scroll.
 */
export async function readElements(driver: BrowserDriver, snapshot: A11ySnapshot, offsetY = 0): Promise<CaptureElement[]> {
  if (driver.elementBoxes === undefined) return [];
  try {
    const got = await driver.elementBoxes();
    const byRef = new Map(identify(snapshot.elements).map((e) => [e.ref, e]));
    const out: CaptureElement[] = [];
    for (const [ref, a] of Object.entries(got.byRef)) {
      const el = byRef.get(ref);
      // The page moved between the two reads when a ref is no longer the same element: keep none rather than a wrong box.
      if (el === undefined || el.role !== a.role || (el.name ?? '') !== (a.name ?? '')) return [];
      if (a.box.width > 0 && a.box.height > 0) {
        out.push({ identity: el.identity, box: { x: a.box.x, y: a.box.y + offsetY, w: a.box.width, h: a.box.height }, role: el.role, ...(el.name !== undefined ? { name: scrubPageText(el.name, 200) } : {}) });
      }
    }
    return out;
  } catch {
    return [];
  }
}
