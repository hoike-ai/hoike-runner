import type { A11ySnapshot, BrowserDriver, ReviewCommand, ReviewCommandResult, ScreenshotImage } from '../../core/driver.js';
import type { ClassifiedRequest } from '../../core/write-policy.js';
import type { StepObservation } from '../../replay/scrub.js';
import { reviewBatchOptions } from '../batch-budget.js';
import { CAPTURE_LIMITS, type CaptureElement, type CaptureTimings } from '../contracts/capture.js';
import { deviceClassOf, type ReviewDevice } from '../contracts/device.js';
import { loadBundle, type MeasureBundle, type MeasureOptions } from './bundle.js';
import { gapFromError, type CaptureGap } from './capture-gaps.js';
import { readElements } from './elements.js';
import { scrubPageText } from './map-result.js';
import { parseBundleResult, type BundleResult } from './result.js';
import { renderTree } from './tree-text.js';

// The browser's half of a review capture: at a step that lands on a screen, scroll to the top, run the measurement bundle and take the first screenshot, read
// the element boxes, then scroll through the rest of the page by 90% of the viewport (at most 8 segments) and back. It reads and scrolls the page and touches nothing else: no
// database, no storage, no rubric. What the bundle found, the images and the gaps come back as they are; Hoʻike's half (`src/review/capture.ts`) turns them into observations and rows.
// It is evidence: it never throws, and a browser command that fails is a gap.

/**
 * The time a review capture may take, and how its browser commands are cut up. A capture never changes a verdict, so it must never be the reason the stall
 * watchdog closes a browser: each batch is small (the first holds the bundle and one screenshot, each later one at most `segmentsPerBatch` segments), each is given
 * a stall allowance from its commands (`reviewBatchOptions`, passed to `driver.reviewBatch`), and when `totalMs` has passed no new batch starts and the rest is a gap.
 */
export const CAPTURE_BUDGET = {
  /** The capture's own deadline from its start: after it no further batch is started. */
  totalMs: 25_000,
  segmentsPerBatch: 3,
  /** What the bundle's eval is allowed beyond its own time box: the script's transfer and the answer's. */
  bundleMarginMs: 1_500,
} as const;

const scrollProgram = (y: number): string => `(function(){window.scrollTo({top:${String(Math.max(0, Math.round(y)))},left:0,behavior:'instant'});return [window.scrollX,window.scrollY];})()`;
const restoreProgram = (x: number, y: number): string => `(function(){window.scrollTo({top:${String(Math.max(0, Math.round(y)))},left:${String(Math.max(0, Math.round(x)))},behavior:'instant'});return [window.scrollX,window.scrollY];})()`;

/** Where each segment starts: 0, then by 90% of the viewport, the last one flush with the bottom of the page; at most `max`. */
export function segmentOffsets(docHeight: number, viewportHeight: number, max: number = CAPTURE_LIMITS.segments): number[] {
  const vh = Math.max(1, viewportHeight);
  const bottom = Math.max(0, Math.round(docHeight - vh));
  const step = 0.9 * vh;
  const out = [0];
  while (out.length < max && out[out.length - 1]! < bottom) out.push(Math.min(Math.round(out[out.length - 1]! + step), bottom));
  return out;
}

/** The snapshot as scrubbed, bounded text (at most 64 KiB; e-mail addresses and phone numbers replaced). */
export function snapshotText(snapshot: A11ySnapshot): string {
  const lines = renderTree(snapshot).split('\n').map((l) => scrubPageText(l, 600));
  let text = lines.join('\n');
  if (Buffer.byteLength(text, 'utf8') > CAPTURE_LIMITS.snapshotBytes) {
    while (lines.length > 1 && Buffer.byteLength(`${lines.join('\n')}\n…`, 'utf8') > CAPTURE_LIMITS.snapshotBytes) lines.pop();
    text = `${lines.join('\n')}\n…`;
  }
  return text;
}

/** At most 256 KiB of element boxes: the first ones in document order are kept. */
export function boundElements(elements: CaptureElement[]): CaptureElement[] {
  const out: CaptureElement[] = [];
  let bytes = 2;
  for (const e of elements) {
    bytes += Buffer.byteLength(JSON.stringify(e), 'utf8') + 1;
    if (bytes > CAPTURE_LIMITS.elementsBytes) break;
    out.push(e);
  }
  return out;
}

/** What the capture needs from the rubric and the product to measure: numbers, never the rubric itself. */
export interface MeasureSettings {
  /** The numeric thresholds of the bundle's checks, flattened (`{ failBelowPx: 24, ... }`). */
  thresholds?: Record<string, number>;
  tokens?: { colors: string[]; fonts: string[] };
  primarySelector?: string;
}

export interface MeasureDeps extends MeasureSettings {
  /** The measurement bundle. Loaded from the pinned axe-core by default. */
  bundle?: MeasureBundle;
  /** Test seam: the pause between a scroll and its screenshot. */
  settleMs?: number;
  /** The capture's own deadline in ms (default `CAPTURE_BUDGET.totalMs`). */
  budgetMs?: number;
}

export interface MeasureInput {
  device: ReviewDevice;
  /** The page as the step left it: the snapshot text and the element identities come from it. */
  snapshot?: A11ySnapshot;
  /**
   * Watch the network while the capture scrolls: the page's own scroll handlers can write (mark as read, infinite scroll, a beacon), and those requests fall between
   * one step's observation and the next. With this, the capture opens its own observation window and hands what it saw to `judgeWrites`, which classifies it by the run's
   * write policy; what it answers is reported as `writes` and as a `write_during_capture` gap. It never changes a verdict.
   */
  judgeWrites?: (observation: StepObservation) => ReadonlyArray<ClassifiedRequest>;
}

/** One viewport screenshot of a scroll position, with where it was taken. */
export interface MeasuredImage {
  /** Its place among the offsets: the first (0) is the one the image checks read. */
  index: number;
  scrollY: number;
  image: ScreenshotImage;
}

/** What the browser gave back for one screen. Nothing in it has been judged. */
export interface ScreenMeasured {
  /** The bundle's answer. Absent when it did not answer, or the page shows a bot check. */
  bundle?: BundleResult;
  elements: CaptureElement[];
  /** Scrubbed. Absent when no snapshot was given, or the page shows a bot check. */
  snapshot?: string;
  images: MeasuredImage[];
  /** The viewport's height, and the whole page's: what the segments were cut from. */
  viewportHeight: number;
  pageHeight: number;
  gaps: CaptureGap[];
  /** Writes the page made while the capture scrolled it, classified by the run's policy (only with `judgeWrites`). */
  writes?: ClassifiedRequest[];
  timings: CaptureTimings;
  /** From the start of the measurement. */
  startedAt: number;
}

/** Measures the page the browser is on. Never throws. */
export async function measureScreen(driver: BrowserDriver, input: MeasureInput, deps: MeasureDeps = {}): Promise<ScreenMeasured | undefined> {
  if (driver.reviewBatch === undefined) return undefined; // a driver that cannot run page programs cannot make a review capture
  const t0 = Date.now();
  const deadline = t0 + (deps.budgetMs ?? CAPTURE_BUDGET.totalMs);
  const bundle = deps.bundle ?? loadBundle();
  const gaps: CaptureGap[] = [];
  const gap = (code: CaptureGap['code'], detail: string): void => { gaps.push({ code, detail }); };
  const timings: CaptureTimings = {};
  const { device } = input;
  const settle = deps.settleMs ?? 150;
  const thresholds = deps.thresholds ?? {};
  /** The browser is gone (closed, or killed by the watchdog): nothing more is asked of it. */
  let browserGone = false;

  // One browser command that never throws: a failure is a gap, and a browser that is gone stops all further work (the step's own commands will say so).
  const batch = async (commands: ReviewCommand[], what: string): Promise<ReviewCommandResult[] | undefined> => {
    if (browserGone) return undefined;
    try {
      return await driver.reviewBatch!(commands, reviewBatchOptions(commands));
    } catch (err) {
      const g = gapFromError(err);
      gap(g.code, `${what}: ${g.detail}`);
      if (g.browserGone) browserGone = true;
      return undefined;
    }
  };

  // The capture scrolls the page, and a page can write when it is scrolled. Its own observation window, so those requests are seen and judged by the run's policy.
  let watching = false;
  if (input.judgeWrites !== undefined && driver.beginObservation !== undefined && driver.endObservation !== undefined) {
    try {
      await driver.beginObservation();
      watching = true;
    } catch (err) {
      gap('capture_failed', `the capture's network watch did not start, so a write made while it scrolled the page was not seen: ${err instanceof Error ? err.message : String(err)}`.slice(0, 240));
    }
  }

  // 1. Scroll to the top (remembering where the page was), the bundle and the first screenshot: one browser command, with its own watchdog budget.
  const bundleBudgetMs = CAPTURE_LIMITS.bundleMs;
  const opts: MeasureOptions = {
    deviceClass: deviceClassOf(device.width, device.touch),
    budgetMs: bundleBudgetMs,
    maxBytes: CAPTURE_LIMITS.observationBytes,
    botCheck: true,
    scrollToTop: { settleMs: settle },
    ...(Object.keys(thresholds).length > 0 ? { thresholds } : {}),
    ...(deps.tokens !== undefined ? { tokens: deps.tokens } : {}),
    ...(deps.primarySelector !== undefined ? { primarySelector: deps.primarySelector } : {}),
  };
  const tb = Date.now();
  const first = await batch([
    { kind: 'eval', script: bundle.programFor(opts), budgetMs: bundleBudgetMs + CAPTURE_BUDGET.bundleMarginMs + settle },
    { kind: 'screenshot' },
  ], 'the first batch (the measurement bundle and the first screenshot)');
  timings.bundleMs = Date.now() - tb;
  const raw = first?.[0];
  const shot0 = first?.[1];
  const result = raw?.ok === true ? parseBundleResult(raw.value) : undefined;
  // Where the page was before the bundle moved it to the top (absent when it was there already, or the bundle did not answer, and then the top): the capture puts it back at the end.
  const restore = result?.scrolledFrom !== undefined ? { x: result.scrolledFrom[0], y: result.scrolledFrom[1] } : { x: 0, y: 0 };
  if (first !== undefined && result === undefined) gap('capture_failed', `the measurement bundle did not answer${raw?.ok === false ? `: ${raw.error}` : ''}`);
  if (first !== undefined && (shot0?.ok !== true || shot0.image === undefined)) gap('capture_failed', `the first screenshot failed${shot0?.ok === false ? `: ${shot0.error}` : ''}`);

  // A page that shows a bot check is not touched. The bundle looked first and ran nothing else; no segment is taken and the capture says so.
  const botCheck = result?.botCheck;
  if (botCheck !== undefined) gap('bot_check', `the page shows a bot check (${botCheck.signal}); Hoʻike does not interact with one, so nothing was measured or captured`);

  // 2. The element boxes in document coordinates (the page is at the top now) and the snapshot text.
  const tn = Date.now();
  const elements = input.snapshot !== undefined && botCheck === undefined && !browserGone && Date.now() < deadline - 3_000 ? await readElements(driver, input.snapshot) : [];
  const snapshot = input.snapshot !== undefined && botCheck === undefined ? snapshotText(input.snapshot) : undefined;
  timings.snapshotMs = Date.now() - tn;

  // 3. The remaining segments, a few to a browser command: scroll, settle, screenshot. When the capture's own time has run out, no further command starts.
  const vh = result?.viewport.h ?? device.height;
  const docH = result?.doc.h ?? device.height;
  const offsets = botCheck !== undefined ? [0] : segmentOffsets(docH, vh);
  const tseg = Date.now();
  const images: Array<ScreenshotImage | undefined> = [botCheck === undefined && shot0?.ok === true ? shot0.image : undefined];
  // The page is at the top now. Taking more segments moves it; a page the bundle moved from somewhere else is not where the step left it. Either way it is put back:
  // by the last segment batch below, or else by a command of its own.
  let restored = offsets.length === 1 && result?.scrolledFrom === undefined;
  const rest = offsets.slice(1);
  for (let at = 0; at < rest.length; at += CAPTURE_BUDGET.segmentsPerBatch) {
    const ys = rest.slice(at, at + CAPTURE_BUDGET.segmentsPerBatch);
    const lastBatch = at + CAPTURE_BUDGET.segmentsPerBatch >= rest.length;
    if (browserGone) { for (const _ of ys) images.push(undefined); continue; }
    if (Date.now() >= deadline) {
      gap('budget_exhausted', `the capture's ${String(Math.round((deps.budgetMs ?? CAPTURE_BUDGET.totalMs) / 1000))} s ran out: the segments from ${String(ys[0])} px down were not taken`);
      for (const _ of rest.slice(at)) images.push(undefined);
      break;
    }
    const cmds: ReviewCommand[] = [];
    for (const y of ys) cmds.push({ kind: 'eval', script: scrollProgram(y) }, { kind: 'wait', ms: settle }, { kind: 'screenshot' });
    if (lastBatch) cmds.push({ kind: 'eval', script: restoreProgram(restore.x, restore.y) });
    const got = await batch(cmds, `the screenshots from ${String(ys[0])} px down`);
    if (lastBatch && got !== undefined) restored = true;
    ys.forEach((y, i) => {
      const sh = got?.[i * 3 + 2];
      if (sh?.ok === true && sh.image !== undefined) images.push(sh.image);
      else {
        images.push(undefined);
        if (got !== undefined) gap('capture_failed', `the screenshot at ${String(y)} px failed${sh?.ok === false ? `: ${sh.error}` : ''}`);
      }
    });
  }
  // A page the capture scrolled is put back where the step left it, also when a batch failed on the way.
  if (!restored && !browserGone) await batch([{ kind: 'eval', script: restoreProgram(restore.x, restore.y) }], 'putting the page back where it was');
  timings.segmentsMs = Date.now() - tseg;

  // The capture's own observation window ends here: what the page sent while it was scrolled is judged by the run's policy.
  let writes: ClassifiedRequest[] | undefined;
  if (watching && !browserGone) {
    try {
      const obs = await driver.endObservation!();
      const judged = input.judgeWrites!(obs);
      if (judged.length > 0) {
        writes = [...judged];
        gap('write_during_capture', `the page made ${String(judged.length)} write request${judged.length === 1 ? '' : 's'} while the capture scrolled it: ${judged.slice(0, 5).map((w) => `${w.method} ${w.path}${w.blocked === true ? ' (blocked)' : ''}`).join(', ')}`);
      }
    } catch {
      /* the network record could not be read: the next step's own window starts clean */
    }
  }

  return {
    ...(result !== undefined ? { bundle: result } : {}),
    elements,
    ...(snapshot !== undefined ? { snapshot } : {}),
    images: images.flatMap((image, index) => (image === undefined ? [] : [{ index, scrollY: offsets[index] ?? 0, image }])),
    viewportHeight: vh,
    pageHeight: docH,
    gaps,
    ...(writes !== undefined ? { writes } : {}),
    timings: { ...timings, totalMs: Date.now() - t0 },
    startedAt: t0,
  };
}
