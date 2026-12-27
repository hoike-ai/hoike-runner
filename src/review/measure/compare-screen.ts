import { COMPARE_LIMITS, layoutSchema, type CompareSettings, type LayoutItem } from '../../contract/compare.js';
import type { A11ySnapshot, BrowserDriver, ReviewCommand, ReviewCommandResult, ScreenshotImage } from '../../core/driver.js';
import type { ClassifiedRequest } from '../../core/write-policy.js';
import { BOT_CHECK_SCRIPT, parseBotCheck } from '../../screens/bot-check.js';
import { reviewBatchOptions } from '../batch-budget.js';
import { gapFromError, type CaptureGap } from './capture-gaps.js';
import { readElements } from './elements.js';
import { scrubPageText } from './map-result.js';
import { PAGE_COMPARE } from './page/compare.js';
import { PAGE_LIB } from './page/lib.js';
import { segmentOffsets, snapshotText, type MeasureInput, type ScreenMeasured } from './screen.js';

// The browser's half of a compare capture: hold the page still, list what is on it and where, and take its screenshots from top to bottom. The order matters, and is the same
// every time: reduced motion, fonts, one scroll to load what loads late, back to the top, animations ended or paused, the caret hidden, then readings until two agree. Only then is
// anything kept. Like a review capture it is evidence: it never throws, and whatever could not be done is a gap, never a difference.

export const COMPARE_BUDGET = {
  /** The capture's own deadline from its start: after it no further screenshot is started. */
  totalMs: 60_000,
  segmentsPerBatch: 3,
  fontsMs: 3_000,
  imagesMs: 4_000,
  /** The stop at each screenful of the first scroll. */
  stepMs: 60,
  /** One reading of the layout. */
  readingMs: 1_000,
  /** Between two readings. */
  everyMs: 250,
  /** What a program is allowed beyond its own time limits. */
  marginMs: 1_500,
} as const;

/** Each program carries the code it needs: a page that navigated meanwhile has none of it. */
const program = (run: string): string => `(async function () {\n${PAGE_LIB}\n${PAGE_COMPARE}\nreturn await ${run};\n})()`;
const HOLD = '(function(){if(window.__hoikeCompare)window.__hoikeCompare.hold();return true;})()';
const at = (n: number): string => String(Math.max(0, Math.round(n)));
const scrollTo = (y: number): string => `(function(){window.scrollTo({top:${at(y)},left:0,behavior:'instant'});return true;})()`;
/** The page as the step left it: scrolled where it was, its paused animations going again, no style sheet of ours. */
const putBack = ([x, y]: [number, number]): string =>
  `(function(){var c=window.__hoikeCompare;if(c){c.release();delete window.__hoikeCompare;}window.scrollTo({top:${at(y)},left:${at(x)},behavior:'instant'});return true;})()`;

type Fields = Record<string, unknown>;
const fieldsOf = (v: unknown): Fields | undefined => (v !== null && typeof v === 'object' && !Array.isArray(v) ? v as Fields : undefined);
const numberOf = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
const heightOf = (v: unknown): number | undefined => { const h = numberOf(fieldsOf(v)?.['h']); return h !== undefined && h > 0 ? h : undefined; };

const words = (v: unknown): string | undefined => (typeof v === 'string' && v !== '' ? scrubPageText(v, COMPARE_LIMITS.nameChars).slice(0, COMPARE_LIMITS.nameChars) : undefined);

/** The page's list with its text scrubbed, checked against the contract: a page can tamper with what a program answers. Undefined: it is not a layout list. */
export function layoutFrom(raw: unknown, limits: { items: number; bytes: number }): { layout: LayoutItem[]; cut: boolean } | undefined {
  if (!Array.isArray(raw)) return undefined;
  const parsed = layoutSchema.safeParse(raw.slice(0, limits.items).map((v) => {
    const { name, heading, landmark, ...rest } = fieldsOf(v) ?? {};
    const mark = fieldsOf(landmark);
    const n = words(name);
    const h = words(heading);
    const m = words(mark?.['name']);
    return { ...rest, ...(n !== undefined ? { name: n } : {}), ...(mark !== undefined ? { landmark: { role: mark['role'], ...(m !== undefined ? { name: m } : {}) } } : {}), ...(h !== undefined ? { heading: h } : {}) };
  }));
  if (!parsed.success) return undefined;
  // Cut from the end, so that every item that is kept still has the item it is in.
  let bytes = 2;
  const end = parsed.data.findIndex((item) => (bytes += Buffer.byteLength(JSON.stringify(item), 'utf8') + 1) > limits.bytes);
  return { layout: end < 0 ? parsed.data : parsed.data.slice(0, end), cut: end >= 0 || raw.length > limits.items };
}

export interface CompareDeps extends CompareSettings {
  /** Test seam: the pause between a scroll and its screenshot. */
  pauseMs?: number;
  /** The capture's own deadline (default `COMPARE_BUDGET.totalMs`). */
  budgetMs?: number;
}

export interface CompareMeasured extends Omit<ScreenMeasured, 'bundle'> {
  /** Empty when it could not be read; a gap says why. */
  layout: LayoutItem[];
}

/** Measures the page the browser is on. Never throws. Undefined: this browser cannot run page programs. */
export async function measureForCompare(driver: BrowserDriver, input: MeasureInput, deps: CompareDeps = {}): Promise<CompareMeasured | undefined> {
  if (driver.reviewBatch === undefined) return undefined;
  const t0 = Date.now();
  const budgetMs = deps.budgetMs ?? COMPARE_BUDGET.totalMs;
  const deadline = t0 + budgetMs;
  const pauseMs = deps.pauseMs ?? 150;
  const freeze = deps.freeze ?? true;
  const maxSegments = deps.segments ?? COMPARE_LIMITS.segments;
  const maxItems = deps.layoutItems ?? COMPARE_LIMITS.layoutItems;
  const gaps: CaptureGap[] = [];
  const gap = (code: CaptureGap['code'], detail: string): void => { gaps.push({ code, detail: detail.slice(0, 300) }); };
  const timings: ScreenMeasured['timings'] = {};
  let browserGone = false;

  /** A browser command that never throws: a failure is a gap, and nothing more is asked of a browser that is gone. */
  const batch = async (commands: ReviewCommand[], what: string): Promise<ReviewCommandResult[] | undefined> => {
    if (browserGone) return undefined;
    try {
      return await driver.reviewBatch!(commands, reviewBatchOptions(commands));
    } catch (err) {
      const g = gapFromError(err);
      gap(g.code, `${what}: ${g.detail}`);
      browserGone = g.browserGone;
      return undefined;
    }
  };
  /** One page program's answer, or undefined with a gap. */
  const ask = async (script: string, limitMs: number, what: string): Promise<Fields | undefined> => {
    const got = await batch([{ kind: 'eval', script, budgetMs: limitMs + COMPARE_BUDGET.marginMs }], what);
    if (got === undefined) return undefined;
    const answer = got[0]?.ok === true ? fieldsOf(got[0].value) : undefined;
    if (answer === undefined) gap('capture_failed', `${what}: ${got[0]?.ok === false ? got[0].error : 'the page did not answer'}`);
    return answer;
  };
  const result = (over: Partial<CompareMeasured> = {}): CompareMeasured => ({
    layout: [], elements: [], images: [], viewportHeight: input.device.height, pageHeight: input.device.height, gaps, startedAt: t0, ...over, timings: { ...timings, totalMs: Date.now() - t0 },
  });

  // A page that shows a bot check is not touched.
  const [looked] = await batch([{ kind: 'eval', script: BOT_CHECK_SCRIPT }], 'looking for a bot check') ?? [];
  const bot = parseBotCheck(looked?.ok === true ? looked.value : undefined);
  if (bot.found) {
    gap('bot_check', `the page shows a bot check (${bot.signal ?? 'a challenge'}); Hoʻike does not interact with one, so nothing was measured or captured`);
    return result();
  }
  if (browserGone) return result();

  // Scrolling a page can make it write. Its own watch, so those requests are seen and judged.
  let watching = false;
  if (input.judgeWrites !== undefined && driver.beginObservation !== undefined && driver.endObservation !== undefined) {
    try {
      await driver.beginObservation();
      watching = true;
    } catch (err) {
      gap('capture_failed', `the network watch did not start, so a write made while the page was scrolled was not seen: ${gapFromError(err).detail}`);
    }
  }

  // 1. Hold the page still, and read the layout until two readings agree.
  if (freeze) {
    try {
      if (driver.setEmulation === undefined) throw new Error('this browser has no such setting');
      await driver.setEmulation({ reducedMotion: true });
    } catch (err) {
      const g = gapFromError(err);
      browserGone = g.browserGone;
      gap(g.code, `the page was not asked for reduced motion: ${g.detail}`);
    }
  }
  const { fontsMs, imagesMs, stepMs, readingMs, everyMs } = COMPARE_BUDGET;
  const ready = await ask(program(`prepare(${JSON.stringify({ fontsMs, imagesMs, stepMs, steps: maxSegments })})`), 2 * fontsMs + imagesMs + maxSegments * stepMs, 'loading the whole page');
  if (ready?.['fonts'] === false) gap('not_settled', `the page's fonts were still loading after ${String(fontsMs / 1000)} s`);
  if (ready?.['images'] === false) gap('not_settled', `some of the page's pictures were still loading after ${String(imagesMs / 1000)} s`);
  const { settleMs } = COMPARE_LIMITS;
  const read = await ask(program(`measure(${JSON.stringify({ freeze, limit: maxItems, settleMs, readingMs, everyMs })})`), settleMs + 2 * readingMs + everyMs, 'reading the layout');
  if (read !== undefined && read['settled'] !== true) gap('not_settled', `the page was still changing after ${String(settleMs / 1000)} s`);
  const list = read !== undefined ? layoutFrom(read['items'], { items: maxItems, bytes: COMPARE_LIMITS.layoutBytes }) : undefined;
  if (read !== undefined && list === undefined) gap('capture_failed', 'the page answered with something that is not a layout list');
  if (list !== undefined && (list.cut || read?.['cut'] === true || read?.['partial'] === true)) {
    gap('layout_cut', `the page has more than the layout list holds: only its first ${String(list.layout.length)} items are in it`);
  }
  timings.settleMs = Date.now() - t0;

  // 2. The elements and the text, read afresh: the scroll may have loaded more than the step saw.
  const tn = Date.now();
  let snapshot: A11ySnapshot | undefined = input.snapshot;
  if (snapshot !== undefined && !browserGone) {
    try {
      snapshot = await driver.snapshot();
    } catch (err) {
      const g = gapFromError(err);
      browserGone = g.browserGone;
      gap(g.code, `the page's text was not read again after it settled: ${g.detail}`);
    }
  }
  const elements = snapshot !== undefined && !browserGone ? await readElements(driver, snapshot) : [];
  timings.snapshotMs = Date.now() - tn;

  // 3. The screenshots, a few to a browser command. What starts to move when it comes into view is held again before each.
  const viewportHeight = heightOf(read?.['viewport']) ?? heightOf(ready?.['viewport']) ?? input.device.height;
  const pageHeight = heightOf(read?.['doc']) ?? heightOf(ready?.['doc']) ?? input.device.height;
  const offsets = segmentOffsets(pageHeight, viewportHeight, maxSegments);
  const reached = offsets.at(-1)! + viewportHeight;
  if (reached < pageHeight - 1) gap('page_cut', `the page is ${String(Math.round(pageHeight))} px long, and the screenshots reach ${String(Math.round(reached))} px`);
  const ts = Date.now();
  const images: Array<{ index: number; scrollY: number; image: ScreenshotImage }> = [];
  for (let from = 0; from < offsets.length && !browserGone; from += COMPARE_BUDGET.segmentsPerBatch) {
    const ys = offsets.slice(from, from + COMPARE_BUDGET.segmentsPerBatch);
    if (Date.now() >= deadline) {
      gap('budget_exhausted', `the capture's ${String(Math.round(budgetMs / 1000))} s ran out: the screenshots from ${String(ys[0])} px down were not taken`);
      break;
    }
    const each = (y: number): ReviewCommand[] => [{ kind: 'eval', script: scrollTo(y) }, { kind: 'wait', ms: pauseMs }, { kind: 'eval', script: HOLD }, { kind: 'screenshot' }];
    const got = await batch(ys.flatMap(each), `the screenshots from ${String(ys[0])} px down`);
    if (got === undefined) continue;
    ys.forEach((y, i) => {
      const shot = got[i * 4 + 3];
      if (shot?.ok === true && shot.image !== undefined) images.push({ index: from + i, scrollY: y, image: shot.image });
      else gap('capture_failed', `the screenshot at ${String(y)} px failed${shot?.ok === false ? `: ${shot.error}` : ''}`);
    });
  }
  timings.segmentsMs = Date.now() - ts;

  // 4. The journey goes on from here, so the page is put back.
  const was = ready?.['from'];
  await batch([{ kind: 'eval', script: putBack(Array.isArray(was) ? [numberOf(was[0]) ?? 0, numberOf(was[1]) ?? 0] : [0, 0]) }], 'putting the page back as it was');

  let writes: ClassifiedRequest[] | undefined;
  if (watching && !browserGone) {
    try {
      const judged = input.judgeWrites!(await driver.endObservation!());
      if (judged.length > 0) {
        writes = [...judged];
        gap('write_during_capture', `the page made ${String(judged.length)} write request${judged.length === 1 ? '' : 's'} while it was captured: ${judged.slice(0, 5).map((w) => `${w.method} ${w.path}${w.blocked === true ? ' (blocked)' : ''}`).join(', ')}`);
      }
    } catch { /* the network record could not be read: the next step's own watch starts clean */ }
  }

  return result({ layout: list?.layout ?? [], elements, ...(snapshot !== undefined ? { snapshot: snapshotText(snapshot) } : {}), images, viewportHeight, pageHeight, ...(writes !== undefined ? { writes } : {}) });
}
