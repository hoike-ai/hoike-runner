import { createHash } from 'node:crypto';
import type { ReviewSettings } from '../contract/job.js';
import type { StepMeasurement } from '../contract/result.js';
import type { DeviceSpec } from '../control/types.js';
import { resolveReviewDevice } from '../review/measure/device.js';
import type { A11ySnapshot, BrowserDriver } from '../core/driver.js';
import type { ClassifiedRequest } from '../core/fixtures.js';
import type { StepObservation } from '../replay/scrub.js';
import type { ReviewDevice } from '../review/contracts/device.js';
import type { MeasureDeps } from '../review/measure/screen.js';
import { boundElements, measureScreen } from '../review/measure/screen.js';
import { scrubBundle } from '../review/measure/scrub-bundle.js';
import type { PictureSink } from './journey.js';

// The runner's half of a review capture, as a job's step event carries it: measure the page the step landed on, keep its screenshots through the
// picture sink, and say what was seen as the contract's `measurement`. The checks' rubric and every row are Hoʻike's.

/** What a job needs to measure its screens. */
export interface Measuring extends MeasureDeps {
  device: ReviewDevice;
}

export interface MeasureStepInput {
  driver: BrowserDriver;
  /** The page as the step left it. Absent: no page text and no element boxes are kept. */
  snapshot?: A11ySnapshot | undefined;
  /** The step the screen was reached at, which names its pictures. */
  step: number;
  pictures: PictureSink;
  /** Classifies what the page wrote while the capture scrolled it, by the job's own write rules. */
  judgeWrites?: ((observation: StepObservation) => ReadonlyArray<ClassifiedRequest>) | undefined;
}

/** Never throws: a screen that could not be measured at all is undefined, and a part that could not be is a gap in it. */
export async function measureStep(measuring: Measuring, input: MeasureStepInput): Promise<StepMeasurement | undefined> {
  const { driver, snapshot, step, pictures } = input;
  const { device, ...deps } = measuring;
  let m;
  try {
    m = await measureScreen(driver, { device, ...(snapshot !== undefined ? { snapshot } : {}), ...(input.judgeWrites !== undefined ? { judgeWrites: input.judgeWrites } : {}) }, deps);
  } catch {
    return undefined;
  }
  if (m === undefined) return undefined;
  const gaps = [...m.gaps];
  const segments: StepMeasurement['segments'] = [];
  for (const { index, scrollY, image } of m.images) {
    try {
      const pictureId = await pictures.keep({ step, image, sha256: createHash('sha256').update(image.bytes).digest('hex') });
      segments.push({ index, scrollY, pictureId, ...(image.width !== undefined && image.height !== undefined ? { image: { width: image.width, height: image.height } } : {}) });
    } catch {
      gaps.push({ code: 'capture_failed', detail: `the screenshot at ${String(scrollY)} px was not stored` });
    }
  }
  return {
    device,
    ...(m.bundle !== undefined ? { bundle: scrubBundle(m.bundle) } : {}),
    elements: boundElements(m.elements),
    ...(m.snapshot !== undefined ? { snapshot: m.snapshot } : {}),
    segments,
    viewportHeight: m.viewportHeight,
    pageHeight: m.pageHeight,
    gaps,
    ...(m.writes !== undefined ? { writes: m.writes } : {}),
    timings: m.timings,
  };
}

/** What a job measures its screens with: the device it runs on, and the numbers its `review` settings carry. */
export function measuringOf(job: { browser?: { device?: DeviceSpec | undefined }; review?: ReviewSettings | undefined }): Measuring {
  const { review } = job;
  return {
    device: resolveReviewDevice(job.browser?.device),
    ...(review?.thresholds !== undefined ? { thresholds: review.thresholds } : {}),
    ...(review?.tokens !== undefined ? { tokens: review.tokens } : {}),
    ...(review?.primarySelector !== undefined ? { primarySelector: review.primarySelector } : {}),
  };
}
