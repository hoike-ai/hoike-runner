import { redactText } from '../../replay/scrub.js';
import type { CaptureElement, Vitals } from '../contracts/capture.js';
import type { Box, DeviceClass, JsonValue } from '../contracts/common.js';
import type { Observation, ObservationOutcome } from '../contracts/observation.js';
import { runCompositionChecks, type SkippedCheck } from '../image/composition-checks.js';
import { layoutFromAtoms } from '../image/atoms-layout.js';
import type { Layout } from '../image/layout.js';
import type { CompositionThresholds } from '../image/thresholds.js';
import { builtInCatalog, type CheckCatalog } from './catalog.js';
import type { ObservationFingerprinter } from './fingerprint.js';
import type { BundleResult, RawAxeIssue, RawItem, RawVitalValue } from './result.js';

// The bundle's answer becomes observations (facts), in the one shape the store keeps: axe-core's violations and incompletes, Hoʻike's DOM checks, the
// composition checks on the DOM basis, and the web vitals. Requirements, categories and thresholds come from the catalog (the rubric's checks); the
// fingerprint from the check's first category leaf and the anchor. Text that came from the page is scrubbed here, once.

const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const PHONE = /(?<![\d.])(?:\+?\d{1,2}[\s.-]?)?(?:\(\d{3}\)|\d{3})[\s.-]?\d{3}[\s.-]?\d{4}(?![\d.])/g;

/** Page text made safe to keep: credentials redacted, URLs scrubbed, e-mail addresses and phone numbers replaced. */
export function scrubPageText(text: string, max = 300): string {
  return redactText(text, max).replace(EMAIL, '[email]').replace(PHONE, '[phone]');
}

/** Finds the snapshot identity (`button "Save" in main`) of an element the bundle reported, from the capture's elements (role, name and box). */
export interface IdentityIndex {
  resolve(q: { role?: string | undefined; name?: string | undefined; box?: Box | undefined }): string | undefined;
}

const canon = (s: string | undefined): string =>
  (s ?? '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
const ROLE_ALIASES: Record<string, string> = { img: 'image', searchbox: 'textbox', combobox: 'combobox' };
const normRole = (r: string | undefined): string => (r === undefined ? '' : (ROLE_ALIASES[r.toLowerCase()] ?? r.toLowerCase()));

function iou(a: Box, b: Box): number {
  const w = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x);
  const h = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y);
  if (w <= 0 || h <= 0) return 0;
  const inter = w * h;
  return inter / (a.w * a.h + b.w * b.h - inter);
}

export function identityIndexFrom(elements: readonly CaptureElement[]): IdentityIndex {
  return {
    resolve({ role, name, box }) {
      const r = normRole(role);
      const n = canon(name);
      let pool = elements.filter((e) => (r === '' || normRole(e.role) === r) && (n === '' || canon(e.name) === n));
      if (pool.length === 0) return undefined;
      if (pool.length === 1 && n !== '') return pool[0]!.identity;
      if (box === undefined) return pool.length === 1 ? pool[0]!.identity : undefined;
      const scored = pool.map((e) => ({ e, s: iou(e.box, box) })).sort((a, b) => b.s - a.s);
      const best = scored[0]!;
      const threshold = n === '' ? 0.6 : 0.3;
      pool = [];
      return best.s >= threshold ? best.e.identity : undefined;
    },
  };
}

export interface MapContext {
  deviceClass: DeviceClass;
  catalog?: CheckCatalog;
  fingerprint: ObservationFingerprinter;
  identities?: IdentityIndex;
  /** Overrides on the composition thresholds (the catalog's are used first). */
  thresholds?: Partial<CompositionThresholds>;
}

export interface MappedMeasurement {
  observations: Observation[];
  /** Checks that did not run, each with the reason (the bundle's own, and the composition checks'). */
  skipped: SkippedCheck[];
  /** The DOM basis layout of the first viewport. */
  layout: Layout;
  vitals?: Vitals;
  /** Where the page's interaction clock stood at this read: the next step's INP is the interactions after it. */
  inpMark?: { timeOrigin: number; at: number };
  axe: { version: string; status: string; violations: number; incomplete: number };
}

/** axe tags like `wcag143` and `wcag1410` name a success criterion: 1.4.3 and 1.4.10. */
export function wcagFromTags(tags: readonly string[]): string[] {
  const out: string[] = [];
  for (const t of tags) {
    const m = /^wcag(\d)(\d)(\d{1,2})$/.exec(t);
    if (m) out.push(`wcag22:${m[1]!}.${m[2]!}.${m[3]!}`);
  }
  return out;
}

const AXE_IMPACT_RANK: Record<string, number> = { minor: 1, moderate: 2, serious: 3, critical: 4 };

/** Core Web Vitals rating (web.dev thresholds: good, needs improvement, poor). */
export function rateVital(name: 'lcp' | 'inp' | 'cls' | 'fcp' | 'ttfb', value: number): 'good' | 'needs-improvement' | 'poor' {
  const t: Record<string, [number, number]> = { lcp: [2500, 4000], inp: [200, 500], cls: [0.1, 0.25], fcp: [1800, 3000], ttfb: [800, 1800] };
  const [good, poor] = t[name]!;
  return value <= good ? 'good' : value <= poor ? 'needs-improvement' : 'poor';
}

const MAX_AXE_OBSERVATIONS = 80;

export function mapBundleResult(res: BundleResult, ctx: MapContext, since?: { timeOrigin: number; at: number }): MappedMeasurement {
  const catalog = ctx.catalog ?? builtInCatalog;
  const observations: Observation[] = [];
  const skipped: SkippedCheck[] = res.skipped.map((s) => ({ check: s.check, reason: s.reason }));
  const bundleVersion = res.version;

  const push = (o: {
    check: string;
    checkVersion: string;
    outcome: ObservationOutcome;
    anchor: string;
    identity?: string | undefined;
    box?: Box | undefined;
    value?: JsonValue | undefined;
    threshold?: JsonValue | undefined;
    impact?: Observation['impact'];
    summary: string;
    fallbackImplements?: string[];
  }): void => {
    const meta = catalog.get(o.check);
    const leaf = meta?.categories[0] ?? 'UX.ROBUST';
    const implementsIds = meta?.implements !== undefined ? [...meta.implements] : (o.fallbackImplements ?? []);
    observations.push({
      check: o.check,
      checkVersion: o.checkVersion,
      outcome: o.outcome,
      ...(o.identity !== undefined ? { identity: o.identity } : {}),
      ...(o.box !== undefined ? { box: o.box } : {}),
      ...(o.value !== undefined ? { value: o.value } : {}),
      ...(o.threshold !== undefined ? { threshold: o.threshold } : {}),
      implements: implementsIds,
      fingerprint: ctx.fingerprint(leaf, o.anchor),
      ...(o.impact !== undefined ? { impact: o.impact } : {}),
      summary: scrubPageText(o.summary, 300),
      basis: 'dom',
    });
  };

  const anchorOf = (item: { identity?: string | undefined; role?: string | undefined; name?: string | undefined; landmark?: string | undefined; selector?: string | undefined }, fallback: string): string => {
    if (item.identity !== undefined) return item.identity;
    if (item.role !== undefined && item.name !== undefined && item.name !== '') return `${item.role} "${item.name}"${item.landmark !== undefined ? ` in ${item.landmark}` : ''}`;
    return item.selector ?? fallback;
  };

  // ---- axe-core ----
  const axe = res.axe;
  const axeVersion = axe !== null ? `axe-core@${axe.version}` : 'axe-core';
  if (axe !== null) {
    const issues: Array<[RawAxeIssue, ObservationOutcome]> = [...axe.violations.map((i): [RawAxeIssue, ObservationOutcome] => [i, 'fail']), ...axe.incomplete.map((i): [RawAxeIssue, ObservationOutcome] => [i, 'incomplete'])];
    let emitted = 0;
    for (const [issue, outcome] of issues) {
      const nodes = issue.nodes.length > 0 ? issue.nodes : [{ target: [] as string[] }];
      for (const node of nodes) {
        if (emitted >= MAX_AXE_OBSERVATIONS) break;
        emitted++;
        const n = node as (typeof issue.nodes)[number];
        const identity = ctx.identities?.resolve({ role: n.role, name: n.name, box: n.box });
        const check = `axe:${issue.id}`;
        const target = n.target?.[0];
        push({
          check,
          checkVersion: axeVersion,
          outcome,
          anchor: anchorOf({ identity, role: n.role, name: n.name, selector: target }, issue.id),
          identity,
          box: n.box,
          value: { rule: issue.id, nodeCount: issue.nodeCount, tags: issue.tags, ...(target !== undefined ? { target } : {}), ...(n.html !== undefined ? { html: scrubPageText(n.html, 160) } : {}), ...(n.why !== undefined ? { why: scrubPageText(n.why, 240) } : {}), ...(n.data !== undefined ? { data: n.data } : {}) },
          ...(issue.impact !== null ? { impact: issue.impact } : {}),
          summary: `${issue.help}${n.html !== undefined ? `: ${n.html}` : ''}`,
          fallbackImplements: wcagFromTags(issue.tags),
        });
      }
    }
    // One run-level observation: how it went, which is also the coverage line (`passes` count as coverage).
    const stages = axe.stages.map((s) => ({ name: s.name, status: s.status, ...(s.ms !== undefined ? { ms: s.ms } : {}) }));
    const ok = axe.status === 'ok';
    push({
      check: 'axe:run',
      checkVersion: axeVersion,
      // `timeout`, `skipped` (a page too big for the box) and `busy` (axe-core from an earlier capture still running) are all the time box; only an error is `incomplete`.
      outcome: ok ? 'pass-summary' : axe.status === 'error' ? 'incomplete' : 'timeout',
      anchor: 'run',
      value: { count: axe.passedRules, status: axe.status, violations: axe.violations.length, incomplete: axe.incomplete.length, stages, ...(axe.nodes !== undefined ? { nodes: axe.nodes } : {}), ...(axe.reason !== undefined ? { reason: axe.reason } : {}) },
      summary: ok ? `axe-core ran ${String(axe.passedRules + axe.violations.length + axe.incomplete.length)} rules: ${String(axe.violations.length)} violations, ${String(axe.incomplete.length)} to review.` : (axe.reason ?? `axe-core ${axe.status}: ${stages.filter((s) => s.status !== 'ok').map((s) => s.name).join(', ')}.`),
    });
  }

  // ---- Hoʻike's DOM checks ----
  const hk = (item: RawItem): void => {
    const identity = ctx.identities?.resolve({ role: item.role, name: item.name, box: item.box });
    push({
      check: item.check,
      checkVersion: bundleVersion,
      outcome: item.outcome,
      anchor: anchorOf({ identity, role: item.role, name: item.name, landmark: item.landmark, selector: item.selector }, 'page'),
      identity,
      box: item.box,
      value: item.value,
      threshold: item.threshold,
      summary: item.summary,
    });
  };
  for (const item of res.checks) hk(item);
  for (const c of res.coverage) {
    // A check cut short that found nothing has not passed: it is reported below as a timeout.
    if (c.count === 0 && c.partial !== true) push({ check: c.check, checkVersion: bundleVersion, outcome: 'pass-summary', anchor: 'page', value: { count: c.examined ?? 0 }, summary: `${c.check} found nothing to report${c.examined !== null ? ` among ${String(c.examined)} examined` : ''}.` });
  }
  // The time box: a check that never started, or was cut off, is a `timeout` observation, so a kit says it was not fully measured.
  for (const t of res.timedOut) push({ check: t.check === 'layout' ? 'hk:capture' : t.check, checkVersion: bundleVersion, outcome: 'timeout', anchor: t.check === 'layout' ? 'layout' : 'page', value: { reason: scrubPageText(t.reason, 200), ...(t.check === 'layout' ? { part: 'layout' } : {}) }, summary: `${t.check === 'layout' ? 'The layout of the first screen' : t.check} ${t.reason}.` });
  for (const e of res.errors) push({ check: e.check, checkVersion: bundleVersion, outcome: 'incomplete', anchor: 'page', value: { error: scrubPageText(e.error, 200) }, summary: `${e.check} could not run: ${e.error}` });

  // ---- the composition checks, DOM basis ----
  const layout = layoutFromAtoms(res.layout, { width: res.viewport.w, height: res.viewport.h });
  const composition = runCompositionChecks({
    layout,
    basis: 'dom',
    platform: 'web',
    deviceClass: ctx.deviceClass,
    controls: res.layout.controls.map((c) => ({ label: scrubPageText(c.label, 200), ...(c.role !== undefined ? { role: c.role } : {}), ...(c.destination !== undefined ? { destination: c.destination } : {}), box: c.box })),
    catalog,
    ...(ctx.thresholds !== undefined ? { thresholds: ctx.thresholds } : {}),
    fingerprint: ctx.fingerprint,
  });
  observations.push(...composition.observations.map((o): Observation => (o.summary !== undefined ? { ...o, summary: scrubPageText(o.summary, 300) } : o)));
  skipped.push(...composition.skipped);

  // ---- web vitals ----
  const vitals = mapVitals(res, ctx, push, since);

  return {
    observations,
    skipped,
    layout,
    ...(vitals.vitals !== undefined ? { vitals: vitals.vitals } : {}),
    ...(vitals.mark !== undefined ? { inpMark: vitals.mark } : {}),
    axe: { version: axe?.version ?? '', status: axe?.status ?? 'off', violations: axe?.violations.length ?? 0, incomplete: axe?.incomplete.length ?? 0 },
  };
}

function mapVitals(
  res: BundleResult,
  _ctx: MapContext,
  push: (o: { check: string; checkVersion: string; outcome: ObservationOutcome; anchor: string; value?: JsonValue; summary: string }) => void,
  since: { timeOrigin: number; at: number } | undefined,
): { vitals?: Vitals; mark?: { timeOrigin: number; at: number } } {
  const v = res.vitals;
  if (v === null) return {};
  const out: Vitals = {};
  const version = 'web-vitals@6.2.3';
  const emit = (name: 'lcp' | 'cls' | 'fcp' | 'ttfb' | 'inp', x: RawVitalValue): void => {
    const rating = rateVital(name, x.value);
    const isCls = name === 'cls';
    push({
      check: `wv:${name}`,
      checkVersion: version,
      outcome: rating === 'good' ? 'pass-summary' : 'signal',
      anchor: x.target ?? 'page',
      value: { ...(isCls ? { cls: Math.round(x.value * 1000) / 1000 } : { ms: Math.round(x.value) }), rating, ...(x.target !== undefined ? { target: scrubPageText(x.target, 120) } : {}) },
      summary: `${name.toUpperCase()} ${isCls ? String(Math.round(x.value * 1000) / 1000) : `${String(Math.round(x.value))} ms`} (${rating.replace('-', ' ')}), one lab run.`,
    });
  };
  if (v.lcp !== undefined) { out.lcpMs = Math.round(v.lcp.value); emit('lcp', v.lcp); }
  if (v.cls !== undefined) { out.cls = Math.round(v.cls.value * 1000) / 1000; emit('cls', v.cls); }
  if (v.fcp !== undefined) { out.fcpMs = Math.round(v.fcp.value); emit('fcp', v.fcp); }
  if (v.ttfb !== undefined) { out.ttfbMs = Math.round(v.ttfb.value); emit('ttfb', v.ttfb); }
  // INP: the worst interaction since the step began (the same document, later than the last read), else none.
  const sameDoc = since !== undefined && v.timeOrigin !== undefined && Math.abs(since.timeOrigin - v.timeOrigin) < 1;
  const entries = (v.inp ?? []).filter((e) => !sameDoc || (e.at ?? Infinity) > since.at);
  const worst = entries.reduce<RawVitalValue | undefined>((a, b) => (a === undefined || b.value > a.value ? b : a), undefined);
  if (worst !== undefined) {
    out.inpMs = Math.round(worst.value);
    emit('inp', worst);
  }
  const mark = v.timeOrigin !== undefined && v.now !== undefined ? { timeOrigin: v.timeOrigin, at: v.now } : undefined;
  return { ...(Object.keys(out).length > 0 ? { vitals: out } : {}), ...(mark !== undefined ? { mark } : {}) };
}

/** The AXE impact ranks, for the measurement reviewer's "serious or worse". */
export const impactRank = (impact: string | undefined): number => (impact !== undefined ? (AXE_IMPACT_RANK[impact] ?? 0) : 0);
