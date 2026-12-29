import type { BrowserDriver, ReviewCommand } from '../core/driver.js';
import { redactText, scrubUrl } from '../replay/scrub.js';
import { reviewBatchOptions } from '../review/batch-budget.js';
import type { Box } from '../review/contracts/common.js';
import { loadBundle } from '../review/measure/bundle.js';
import { parseBundleResult, type BundleResult, type RawAxeNode, type RawItem } from '../review/measure/result.js';
import { LOOK_LIMITS } from './probe.js';

// The look check: visual faults that the page itself proves, with no design to compare with and no model. Every pictured page is asked for styles the browser drops because of a CSS
// variable, and for broken and stretched images. The first time a run is on a screen, it is also asked whether it scrolls sideways, cuts text off, or has text too faint to read.

/** The checks of every pictured page (`look/probe.ts`). */
export const PAGE_LOOK_CHECKS = ['hk:undefined-style', 'hk:style-type', 'hk:broken-image', 'hk:stretched-image'] as const;
/** The checks of each new screen: the review capture's own (`review/measure`). */
export const SCREEN_LOOK_CHECKS = ['hk:reflow', 'hk:clipped-text', 'axe:color-contrast'] as const;
export const LOOK_CHECKS = [...PAGE_LOOK_CHECKS, ...SCREEN_LOOK_CHECKS] as const;
export type LookCheck = (typeof LOOK_CHECKS)[number];

/** The W3C's five outcomes of a check (EARL). `cantTell`: a person has to look. `untested`: it did not run. */
export const LOOK_OUTCOMES = ['passed', 'failed', 'cantTell', 'inapplicable', 'untested'] as const;
export type LookOutcome = (typeof LOOK_OUTCOMES)[number];

/** Why a check can't tell, saw only part of the page, or did not run. */
export const LOOK_REASONS = ['cut_short', 'sheets_not_readable', 'images_not_ready', 'needs_a_person', 'page_too_big', 'bot_check', 'no_answer'] as const;
export type LookReason = (typeof LOOK_REASONS)[number];
/** With one of these the check did not see all of the page. The others are answers about a page that it saw. */
const PARTIAL: ReadonlySet<LookReason> = new Set(['cut_short', 'sheets_not_readable', 'images_not_ready', 'page_too_big', 'no_answer', 'bot_check']);

export const LOOK_STATUSES = ['checked', 'partly', 'not_checked'] as const;
export type LookStatus = (typeof LOOK_STATUSES)[number];

export interface LookResult { check: LookCheck; outcome: LookOutcome; reason?: LookReason }

export interface LookSize { width: number; height: number }

/** One thing wrong with a page, or one that a person has to judge (`cantTell`). The same `key` on another page is the same thing. */
export interface LookProblem {
  check: LookCheck;
  outcome: 'failed' | 'cantTell';
  key: string;
  /** The first element it is seen on, one on the picture before one that isn't. */
  element?: { selector: string; role?: string; name?: string };
  /** Where that element is on the picture, in CSS pixels. Absent when it is not on it. */
  box?: Box;
  /** How many elements have it. */
  count: number;
  /** A style the browser dropped. `variable`: the name to define, or whose value is wrong. `rule` is absent for a `style` attribute, `sheet` for a style inside the page. */
  style?: { variable: string; properties: string[]; rule?: string; sheet?: string; value?: string };
  /** `address` is absent for an image inside the page. */
  image?: { address?: string; shown?: LookSize; natural?: LookSize };
  contrast?: { text: string; background: string; ratio: number; needs: number };
  /** How wide the page is, and how wide its window. */
  sideways?: { page: number; window: number };
  /** The text that is cut off. */
  text?: string;
}

/** What one look at a page found. */
export interface LookReport {
  /** Of the checks that were asked for: all saw the whole page, some did not, or none ran. */
  status: LookStatus;
  /** The first reason why not all did. */
  reason?: LookReason;
  viewport?: LookSize;
  /** The checks that were asked for. */
  checks: LookResult[];
  problems: LookProblem[];
  /** Stylesheets from another site, whose rules a page may not read. */
  notReadable: string[];
  /** How long the browser took. */
  ms: number;
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const num = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const text = (v: unknown, max: number): string | undefined => {
  const said = typeof v === 'string' ? redactText(v.trim(), max) : '';
  return said === '' ? undefined : said;
};
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
/** An address on the web, without its query. */
const webAddress = (v: unknown): string | undefined => (typeof v === 'string' && /^https?:/i.test(v) ? scrubUrl(v.replace(/[?#].*$/, ''), LOOK_LIMITS.text) : undefined);
const sizeOf = (v: unknown): LookSize | undefined => (isObject(v) && num(v['width']) && num(v['height']) && v['width'] > 0 && v['height'] > 0 ? { width: v['width'], height: v['height'] } : undefined);
const boxOf = (v: unknown): Box | undefined => {
  if (!isObject(v)) return undefined;
  const { x, y, w, h } = v;
  return num(x) && num(y) && num(w) && num(h) && w > 0 && h > 0 ? { x, y, w, h } : undefined;
};

function elementOf(v: unknown): LookProblem['element'] {
  const selector = isObject(v) ? text(v['selector'], LOOK_LIMITS.text) : undefined;
  if (!isObject(v) || selector === undefined) return undefined;
  const [role, name] = [text(v['role'], LOOK_LIMITS.name), text(v['name'], LOOK_LIMITS.name)];
  return { selector, ...(role !== undefined ? { role } : {}), ...(name !== undefined ? { name } : {}) };
}

function problemOf(v: unknown): LookProblem | undefined {
  if (!isObject(v)) return undefined;
  const check = PAGE_LOOK_CHECKS.find((c) => c === v['check']);
  const element = elementOf(v['element']);
  if (check === undefined || element === undefined) return undefined;
  const box = boxOf(v['box']);
  const seen = { check, outcome: 'failed' as const, element, ...(box !== undefined ? { box } : {}), count: num(v['count']) ? Math.max(1, Math.round(v['count'])) : 1 };
  if (check === 'hk:undefined-style' || check === 'hk:style-type') {
    const variable = text(v['variable'], LOOK_LIMITS.name);
    const properties = list(v['properties']).flatMap((p) => text(p, LOOK_LIMITS.name) ?? []).slice(0, LOOK_LIMITS.properties);
    if (variable?.startsWith('--') !== true || properties.length === 0) return undefined;
    const [rule, sheet, value] = [text(v['rule'], LOOK_LIMITS.text), webAddress(v['sheet']), text(v['value'], LOOK_LIMITS.name)];
    return { ...seen, key: `${check} ${variable}`, style: { variable, properties, ...(rule !== undefined ? { rule } : {}), ...(sheet !== undefined ? { sheet } : {}), ...(value !== undefined ? { value } : {}) } };
  }
  const [address, shown, natural] = [webAddress(v['address']), sizeOf(v['shown']), sizeOf(v['natural'])];
  return { ...seen, key: `${check} ${address ?? element.selector}`, image: { ...(address !== undefined ? { address } : {}), ...(shown !== undefined ? { shown } : {}), ...(natural !== undefined ? { natural } : {}) } };
}

/** Failed when anything did. Otherwise a check that did not see everything can't tell, and one with nothing to look at does not apply. */
const resultOf = (check: LookCheck, found: readonly LookProblem[], reason: LookReason | undefined, applies: boolean): LookResult => {
  const outcome = found.some((p) => p.check === check) ? 'failed' : reason !== undefined ? 'cantTell' : applies ? 'passed' : 'inapplicable';
  return { check, outcome, ...(reason !== undefined ? { reason } : {}) };
};

const unique = (problems: readonly LookProblem[]): LookProblem[] => {
  const by = new Map<string, LookProblem>();
  for (const p of problems) {
    const before = by.get(p.key);
    by.set(p.key, before === undefined ? p : { ...(before.box === undefined && p.box !== undefined ? p : before), count: before.count + p.count });
  }
  return [...by.values()];
};

/** What a look comes to. */
function reportOf({ viewport, checks, problems, notReadable, ms }: Pick<LookReport, 'viewport' | 'checks' | 'problems' | 'notReadable' | 'ms'>): LookReport {
  const partial = checks.find((c) => c.reason !== undefined && PARTIAL.has(c.reason))?.reason;
  const status: LookStatus = checks.every((c) => c.outcome === 'untested') ? 'not_checked' : partial !== undefined ? 'partly' : 'checked';
  return { status, ...(partial !== undefined ? { reason: partial } : {}), ...(viewport !== undefined ? { viewport } : {}), checks, problems, notReadable, ms };
}

const untested = (checks: readonly LookCheck[], reason: LookReason): LookResult[] => checks.map((check) => ({ check, outcome: 'untested', reason }));

/** The page program's answer, scrubbed and bounded: the page can have put anything in it. Throws when it is no answer. */
export function readLook(value: unknown): LookReport {
  const viewport = isObject(value) ? sizeOf(value['viewport']) : undefined;
  if (!isObject(value) || viewport === undefined || !isObject(value['styles']) || !isObject(value['images'])) throw new Error('unrecognized answer of the look check');
  const { styles, images } = value as { styles: Record<string, unknown>; images: Record<string, unknown> };
  const problems = unique([...list(styles['problems']), ...list(images['problems'])].slice(0, 2 * LOOK_LIMITS.problems).flatMap((p) => problemOf(p) ?? []));
  const notReadable = [...new Set(list(styles['notReadable']).flatMap((s) => webAddress(s) ?? []))].slice(0, LOOK_LIMITS.sheets);
  const more = value['more'] === true || problems.length > LOOK_LIMITS.problems;
  const ofStyles: LookReason | undefined = styles['capped'] === true || more ? 'cut_short' : notReadable.length > 0 ? 'sheets_not_readable' : undefined;
  const ofImages: LookReason | undefined = images['capped'] === true || more ? 'cut_short' : num(images['unsure']) && images['unsure'] > 0 ? 'images_not_ready' : undefined;
  const [used, examined] = [styles['used'] !== 0, images['examined'] !== 0];
  return reportOf({
    viewport, notReadable, ms: num(value['ms']) ? Math.max(0, Math.round(value['ms'])) : 0, problems: problems.slice(0, LOOK_LIMITS.problems),
    checks: PAGE_LOOK_CHECKS.map((c) => (c === 'hk:undefined-style' || c === 'hk:style-type' ? resultOf(c, problems, ofStyles, used) : resultOf(c, problems, ofImages, examined))),
  });
}

/** How long the checks of a new screen may work on the page. */
const SCREEN_MS = 1_500;

/** A box of the measurement, which is on the document, as a place on the picture. */
function onPicture(b: Box | undefined, { viewport: v }: BundleResult): Box | undefined {
  if (b === undefined) return undefined;
  const x = Math.max(0, b.x - v.scrollX);
  const y = Math.max(0, b.y - v.scrollY);
  return boxOf({ x, y, w: Math.min(v.w, b.x - v.scrollX + b.w) - x, h: Math.min(v.h, b.y - v.scrollY + b.h) - y });
}

function clippedOrWide(item: RawItem, result: BundleResult): LookProblem | undefined {
  const value = isObject(item.value) ? item.value : {};
  const element = elementOf(item);
  const box = onPicture(item.box, result);
  const at = { ...(element !== undefined ? { element } : {}), ...(box !== undefined ? { box } : {}), count: 1 };
  if (item.check === 'hk:reflow' && num(value['scrollWidth']) && num(value['clientWidth'])) {
    return { check: 'hk:reflow', outcome: 'failed', key: 'hk:reflow', ...at, sideways: { page: value['scrollWidth'], window: value['clientWidth'] } };
  }
  // Text for a screen reader alone is kept in a box of a pixel. Whether other text is cut off on purpose, only a person can say.
  if (item.check !== 'hk:clipped-text' || (item.box !== undefined && (item.box.w <= 2 || item.box.h <= 2))) return undefined;
  const said = text(item.name, LOOK_LIMITS.name);
  return { check: 'hk:clipped-text', outcome: 'cantTell', key: `hk:clipped-text ${said ?? item.selector ?? ''}`, ...at, ...(said !== undefined ? { text: said } : {}) };
}

/** Text of one color on one background is one problem, however many elements have it. */
function faint(node: RawAxeNode, result: BundleResult): LookProblem | undefined {
  const d = isObject(node.data) ? node.data : {};
  const [ink, background, needs] = [text(d['fgColor'], 40), text(d['bgColor'], 40), Number.parseFloat(String(d['expectedContrastRatio']))];
  if (ink === undefined || background === undefined || !num(d['contrastRatio']) || !num(needs)) return undefined;
  const element = elementOf({ selector: node.target[0], role: node.role, name: node.name });
  const box = onPicture(node.box, result);
  return {
    check: 'axe:color-contrast', outcome: 'failed', key: `axe:color-contrast ${ink} on ${background}`, ...(element !== undefined ? { element } : {}), ...(box !== undefined ? { box } : {}), count: 1,
    contrast: { text: ink, background, ratio: d['contrastRatio'], needs },
  };
}

/** The checks of a new screen, from the measurement bundle's answer. */
export function readScreenLook(result: BundleResult): Pick<LookReport, 'checks' | 'problems'> {
  if (result.botCheck !== undefined) return { checks: untested(SCREEN_LOOK_CHECKS, 'bot_check'), problems: [] };
  const violations = result.axe?.violations.filter((v) => v.id === 'color-contrast') ?? [];
  const problems = unique([...result.checks.flatMap((i) => clippedOrWide(i, result) ?? []), ...violations.flatMap((v) => v.nodes).flatMap((n) => faint(n, result) ?? [])]);
  const own = (check: 'hk:reflow' | 'hk:clipped-text'): LookResult => {
    if (result.errors.some((e) => e.check === check) || !result.coverage.some((c) => c.check === check)) return result.timedOut.some((t) => t.check === check) ? { check, outcome: 'untested', reason: 'cut_short' } : { check, outcome: 'untested', reason: 'no_answer' };
    const cut = result.timedOut.some((t) => t.check === check);
    const found = problems.find((p) => p.check === check);
    if (found?.outcome === 'failed') return { check, outcome: 'failed', ...(cut ? { reason: 'cut_short' as const } : {}) };
    return cut ? { check, outcome: 'cantTell', reason: 'cut_short' } : found !== undefined ? { check, outcome: 'cantTell', reason: 'needs_a_person' } : { check, outcome: 'passed' };
  };
  const contrast = (): LookResult => {
    const check = 'axe:color-contrast';
    const { axe } = result;
    if (axe === null || axe.status === 'error') return { check, outcome: 'untested', reason: 'no_answer' };
    if (axe.status !== 'ok') return { check, outcome: 'untested', reason: axe.status === 'skipped' ? 'page_too_big' : 'cut_short' };
    if (violations.length > 0) return { check, outcome: 'failed', ...(result.truncated || violations.some((v) => v.nodeCount > v.nodes.length) ? { reason: 'cut_short' as const } : {}) };
    // What axe-core calls incomplete, a background that is a picture for one, is no fault and no pass.
    if (axe.incomplete.some((i) => i.id === 'color-contrast')) return { check, outcome: 'cantTell', reason: 'needs_a_person' };
    return { check, outcome: axe.passedRules > 0 ? 'passed' : 'inapplicable' };
  };
  return { checks: [own('hk:reflow'), own('hk:clipped-text'), contrast()], problems: problems.slice(0, LOOK_LIMITS.problems) };
}

async function screenLook(driver: BrowserDriver): Promise<Pick<LookReport, 'checks' | 'problems'>> {
  const commands: ReviewCommand[] = [{ kind: 'eval', script: loadBundle().programFor({ deviceClass: 'auto', only: SCREEN_LOOK_CHECKS, budgetMs: SCREEN_MS, checksBudgetMs: SCREEN_MS / 3, axeNodeCap: 40, botCheck: true }), budgetMs: SCREEN_MS + 500 }];
  const [answer] = await driver.reviewBatch!(commands, reviewBatchOptions(commands));
  const result = answer?.ok === true ? parseBundleResult(answer.value) : undefined;
  if (result === undefined) throw new Error('the checks of the screen did not answer');
  return readScreenLook(result);
}

/** Looks at the page as it is. `newScreen`: the run was not on this screen before. It is evidence, so it never throws. Empty: this browser can't look. */
export async function lookAt(driver: BrowserDriver, { newScreen = false }: { newScreen?: boolean } = {}): Promise<{ look?: LookReport }> {
  if (driver.look === undefined) return {};
  const began = Date.now();
  const page = await driver.look().catch((): LookReport => reportOf({ checks: untested(PAGE_LOOK_CHECKS, 'no_answer'), problems: [], notReadable: [], ms: 0 }));
  if (!newScreen || driver.reviewBatch === undefined) return { look: { ...page, ms: Date.now() - began } };
  const screen = await screenLook(driver).catch(() => ({ checks: untested(SCREEN_LOOK_CHECKS, 'no_answer'), problems: [] }));
  return { look: reportOf({ ...page, checks: [...page.checks, ...screen.checks], problems: [...page.problems, ...screen.problems], ms: Date.now() - began }) };
}
