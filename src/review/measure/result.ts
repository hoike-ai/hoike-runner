import type { Box, JsonValue } from '../contracts/common.js';
import type { AxeImpact } from '../contracts/observation.js';

// What the bundle answers (`page/run.ts`), parsed. The answer crosses from a page, so it is read defensively: a field of the wrong type is dropped, a
// string is cut, a list is capped. Nothing here trusts the page.

export interface RawItem {
  check: string;
  outcome: 'fail' | 'signal' | 'incomplete';
  role?: string;
  name?: string;
  selector?: string;
  landmark?: string;
  box?: Box;
  value?: JsonValue;
  threshold?: JsonValue;
  summary: string;
  /** The item is a soft signal (an untracked busy indicator): shown, never proposed. */
  soft?: boolean;
}

export interface RawAxeNode {
  target: string[];
  html?: string;
  why?: string;
  data?: JsonValue;
  box?: Box;
  role?: string;
  name?: string;
}

export interface RawAxeIssue {
  id: string;
  impact: AxeImpact | null;
  tags: string[];
  help: string;
  nodeCount: number;
  nodes: RawAxeNode[];
}

export interface RawAxeStage {
  name: string;
  status: 'ok' | 'timeout' | 'error';
  ms?: number;
  reason?: string;
  /** What the stage was expected to cost when it was not started for want of time. */
  estimateMs?: number;
}

export interface RawAxe {
  version: string;
  status: 'ok' | 'timeout' | 'error' | 'skipped' | 'busy';
  reason?: string;
  violations: RawAxeIssue[];
  incomplete: RawAxeIssue[];
  passedRules: number;
  stages: RawAxeStage[];
  nodes?: number;
}

export interface RawAtom {
  k: 't' | 'c' | 'm' | 'i';
  x: number;
  y: number;
  w: number;
  h: number;
  ct?: 'outlined' | 'filled' | 'icon' | 'text';
  role?: string;
  name?: string;
  dest?: string;
}

export interface RawControl {
  label: string;
  role?: string;
  destination?: string;
  box: Box;
}

export interface RawDivider {
  y: number;
  x0: number;
  x1: number;
}

export interface RawLayout {
  atoms: RawAtom[];
  controls: RawControl[];
  dividers: RawDivider[];
  truncated: boolean;
}

export interface RawVitalValue {
  value: number;
  rating?: string;
  /** Attribution: the element or interaction behind it (`img.hero`, `button#save`). */
  target?: string;
  /** Milliseconds since the page started, when it was seen. */
  at?: number;
}

export interface RawVitals {
  lcp?: RawVitalValue;
  cls?: RawVitalValue;
  fcp?: RawVitalValue;
  ttfb?: RawVitalValue;
  /** Every interaction the page saw, with when, so a step's INP is the ones since the step began. */
  inp?: RawVitalValue[];
  /** The page's time origin and its clock at the read, to tell one document from the next. */
  timeOrigin?: number;
  now?: number;
}

export interface BundleResult {
  version: string;
  url: string;
  title: string;
  lang: string;
  viewport: { w: number; h: number; dpr: number; scrollY: number; scrollX: number };
  doc: { w: number; h: number; nodes: number };
  checks: RawItem[];
  coverage: Array<{ check: string; examined: number | null; count: number; ms: number; partial?: true }>;
  skipped: Array<{ check: string; reason: string }>;
  /** Checks the time box cut short or never started: `reason` says which (the page's `partial` and `not started`). */
  timedOut: Array<{ check: string; reason: string }>;
  errors: Array<{ check: string; error: string }>;
  axe: RawAxe | null;
  layout: RawLayout;
  vitals: RawVitals | null;
  busy: { active: number } | null;
  timings: { checksMs: number; atomsMs: number; axeMs: number; totalMs: number };
  truncated: boolean;
  bytes: number;
  ua: string;
  /** Where the page was scrolled to before the bundle moved it to the top (only when it had been moved): the capture puts it back. */
  scrolledFrom?: [number, number];
  /** The page shows a bot check: nothing else was run on it. */
  botCheck?: { found: true; signal: string };
  /** The device class the page worked out, when it was asked to (`auto`). */
  deviceClass?: 'phone' | 'tablet' | 'laptop' | 'desktop';
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown, max: number): string => (typeof v === 'string' ? v.slice(0, max) : '');
const num = (v: unknown, fallback = 0): number => (typeof v === 'number' && Number.isFinite(v) ? v : fallback);
const arr = (v: unknown, max: number): unknown[] => (Array.isArray(v) ? v.slice(0, max) : []);

function box(v: unknown): Box | undefined {
  if (!isObj(v)) return undefined;
  const b = { x: num(v['x']), y: num(v['y']), w: num(v['w']), h: num(v['h']) };
  return b.w >= 0 && b.h >= 0 ? b : undefined;
}

/** A JSON value from the page, bounded: depth 4, strings cut to 300, arrays to 20, objects to 24 keys. */
export function boundedJson(v: unknown, depth = 4): JsonValue | undefined {
  if (v === null) return null;
  if (typeof v === 'boolean') return v;
  if (typeof v === 'number') return Number.isFinite(v) ? v : undefined;
  if (typeof v === 'string') return v.slice(0, 300);
  if (depth <= 0) return undefined;
  if (Array.isArray(v)) {
    return v.slice(0, 20).flatMap((x) => {
      const j = boundedJson(x, depth - 1);
      return j === undefined ? [] : [j];
    });
  }
  if (isObj(v)) {
    const out: Record<string, JsonValue> = {};
    for (const k of Object.keys(v).slice(0, 24)) {
      const j = boundedJson(v[k], depth - 1);
      if (j !== undefined) out[k.slice(0, 60)] = j;
    }
    return out;
  }
  return undefined;
}

function item(v: unknown): RawItem | undefined {
  if (!isObj(v) || typeof v['check'] !== 'string') return undefined;
  const outcome = v['outcome'] === 'fail' || v['outcome'] === 'signal' || v['outcome'] === 'incomplete' ? v['outcome'] : 'signal';
  const b = box(v['box']);
  const value = boundedJson(v['value']);
  const threshold = boundedJson(v['threshold']);
  return {
    check: str(v['check'], 60),
    outcome,
    ...(typeof v['role'] === 'string' ? { role: str(v['role'], 40) } : {}),
    ...(typeof v['name'] === 'string' && v['name'] !== '' ? { name: str(v['name'], 200) } : {}),
    ...(typeof v['selector'] === 'string' ? { selector: str(v['selector'], 300) } : {}),
    ...(typeof v['landmark'] === 'string' && v['landmark'] !== '' ? { landmark: str(v['landmark'], 40) } : {}),
    ...(b !== undefined ? { box: b } : {}),
    ...(value !== undefined ? { value } : {}),
    ...(threshold !== undefined ? { threshold } : {}),
    summary: str(v['summary'], 300),
    ...(v['soft'] === true ? { soft: true } : {}),
  };
}

const IMPACTS = ['minor', 'moderate', 'serious', 'critical'] as const;

function axeIssue(v: unknown): RawAxeIssue | undefined {
  if (!isObj(v) || typeof v['id'] !== 'string') return undefined;
  const impact = IMPACTS.find((i) => i === v['impact']) ?? null;
  return {
    id: str(v['id'], 80),
    impact,
    tags: arr(v['tags'], 12)
      .filter((t): t is string => typeof t === 'string')
      .map((t) => t.slice(0, 40)),
    help: str(v['help'], 200),
    nodeCount: num(v['nodeCount']),
    nodes: arr(v['nodes'], 12).flatMap((n): RawAxeNode[] => {
      if (!isObj(n)) return [];
      const b = box(n['box']);
      const data = boundedJson(n['data']);
      return [
        {
          target: arr(n['target'], 3)
            .filter((t): t is string => typeof t === 'string')
            .map((t) => t.slice(0, 300)),
          ...(typeof n['html'] === 'string' ? { html: str(n['html'], 200) } : {}),
          ...(typeof n['why'] === 'string' && n['why'] !== '' ? { why: str(n['why'], 300) } : {}),
          ...(data !== undefined ? { data } : {}),
          ...(b !== undefined ? { box: b } : {}),
          ...(typeof n['role'] === 'string' ? { role: str(n['role'], 40) } : {}),
          ...(typeof n['name'] === 'string' && n['name'] !== '' ? { name: str(n['name'], 200) } : {}),
        },
      ];
    }),
  };
}

function vital(v: unknown): RawVitalValue | undefined {
  if (!isObj(v) || typeof v['value'] !== 'number' || !Number.isFinite(v['value'])) return undefined;
  return {
    value: v['value'],
    ...(typeof v['rating'] === 'string' ? { rating: str(v['rating'], 24) } : {}),
    ...(typeof v['target'] === 'string' ? { target: str(v['target'], 160) } : {}),
    ...(typeof v['at'] === 'number' && Number.isFinite(v['at']) ? { at: v['at'] } : {}),
  };
}

function vitals(v: unknown): RawVitals | null {
  if (!isObj(v)) return null;
  const out: RawVitals = {};
  for (const k of ['lcp', 'cls', 'fcp', 'ttfb'] as const) {
    const x = vital(v[k]);
    if (x !== undefined) out[k] = x;
  }
  const inp = arr(v['inp'], 60).flatMap((x) => {
    const y = vital(x);
    return y === undefined ? [] : [y];
  });
  if (inp.length > 0) out.inp = inp;
  if (typeof v['timeOrigin'] === 'number' && Number.isFinite(v['timeOrigin'])) out.timeOrigin = v['timeOrigin'];
  if (typeof v['now'] === 'number' && Number.isFinite(v['now'])) out.now = v['now'];
  return out;
}

function axeBlock(raw: unknown): RawAxe | null {
  if (!isObj(raw)) return null;
  const issues = (v: unknown): RawAxeIssue[] =>
    arr(v, 120).flatMap((x) => {
      const i = axeIssue(x);
      return i === undefined ? [] : [i];
    });
  return {
    version: str(raw['version'], 20),
    status: raw['status'] === 'timeout' || raw['status'] === 'error' || raw['status'] === 'skipped' || raw['status'] === 'busy' ? raw['status'] : 'ok',
    ...(typeof raw['reason'] === 'string' ? { reason: str(raw['reason'], 300) } : {}),
    violations: issues(raw['violations']),
    incomplete: issues(raw['incomplete']),
    passedRules: num(raw['passedRules']),
    stages: arr(raw['stages'], 10).flatMap((s): RawAxeStage[] =>
      isObj(s) && typeof s['name'] === 'string'
        ? [{ name: str(s['name'], 40), status: s['status'] === 'timeout' || s['status'] === 'error' ? s['status'] : 'ok', ...(typeof s['ms'] === 'number' ? { ms: s['ms'] } : {}), ...(typeof s['reason'] === 'string' ? { reason: str(s['reason'], 200) } : {}), ...(typeof s['estimateMs'] === 'number' ? { estimateMs: s['estimateMs'] } : {}) }]
        : [],
    ),
    ...(typeof raw['nodes'] === 'number' ? { nodes: raw['nodes'] } : {}),
  };
}

function layoutBlock(lay: Record<string, unknown>): RawLayout {
  return {
    atoms: arr(lay['atoms'], 800).flatMap((a): RawAtom[] => {
      if (!isObj(a) || !['t', 'c', 'm', 'i'].includes(a['k'] as string)) return [];
      const ct = ['outlined', 'filled', 'icon', 'text'].includes(a['ct'] as string) ? (a['ct'] as RawAtom['ct']) : undefined;
      return [
        {
          k: a['k'] as RawAtom['k'],
          x: num(a['x']),
          y: num(a['y']),
          w: num(a['w']),
          h: num(a['h']),
          ...(ct !== undefined ? { ct } : {}),
          ...(typeof a['role'] === 'string' ? { role: str(a['role'], 40) } : {}),
          ...(typeof a['name'] === 'string' ? { name: str(a['name'], 200) } : {}),
          ...(typeof a['dest'] === 'string' ? { dest: str(a['dest'], 300) } : {}),
        },
      ];
    }),
    controls: arr(lay['controls'], 80).flatMap((c): RawControl[] => {
      const b = isObj(c) ? box(c['box']) : undefined;
      if (!isObj(c) || b === undefined) return [];
      return [{ label: str(c['label'], 200), ...(typeof c['role'] === 'string' ? { role: str(c['role'], 40) } : {}), ...(typeof c['destination'] === 'string' && c['destination'] !== '' ? { destination: str(c['destination'], 300) } : {}), box: b }];
    }),
    dividers: arr(lay['dividers'], 80).flatMap((d): RawDivider[] => (isObj(d) ? [{ y: num(d['y']), x0: num(d['x0']), x1: num(d['x1']) }] : [])),
    truncated: lay['truncated'] === true,
  };
}

/** Parses the bundle's answer. Returns `undefined` when it is not an answer at all (the page threw, or the script never ran). */
export function parseBundleResult(raw: unknown): BundleResult | undefined {
  if (!isObj(raw) || typeof raw['version'] !== 'string' || !isObj(raw['viewport']) || !isObj(raw['doc'])) return undefined;
  const vp = raw['viewport'];
  const doc = raw['doc'];
  const tm = isObj(raw['timings']) ? raw['timings'] : {};
  return {
    version: str(raw['version'], 40),
    url: str(raw['url'], 2000),
    title: str(raw['title'], 120),
    lang: str(raw['lang'], 20),
    viewport: { w: num(vp['w']), h: num(vp['h']), dpr: num(vp['dpr'], 1), scrollY: num(vp['scrollY']), scrollX: num(vp['scrollX']) },
    doc: { w: num(doc['w']), h: num(doc['h']), nodes: num(doc['nodes']) },
    checks: arr(raw['checks'], 400).flatMap((x) => {
      const i = item(x);
      return i === undefined ? [] : [i];
    }),
    coverage: arr(raw['coverage'], 60).flatMap((c) => (isObj(c) && typeof c['check'] === 'string' ? [{ check: str(c['check'], 60), examined: typeof c['examined'] === 'number' ? c['examined'] : null, count: num(c['count']), ms: num(c['ms']), ...(c['partial'] === true ? { partial: true as const } : {}) }] : [])),
    timedOut: arr(raw['timedOut'], 60).flatMap((c) => (isObj(c) && typeof c['check'] === 'string' ? [{ check: str(c['check'], 60), reason: str(c['reason'], 200) }] : [])),
    skipped: arr(raw['skipped'], 60).flatMap((c) => (isObj(c) && typeof c['check'] === 'string' ? [{ check: str(c['check'], 60), reason: str(c['reason'], 200) }] : [])),
    errors: arr(raw['errors'], 60).flatMap((c) => (isObj(c) && typeof c['check'] === 'string' ? [{ check: str(c['check'], 60), error: str(c['error'], 200) }] : [])),
    axe: axeBlock(raw['axe']),
    layout: layoutBlock(isObj(raw['layout']) ? raw['layout'] : {}),
    vitals: vitals(raw['vitals']),
    busy: isObj(raw['busy']) ? { active: num(raw['busy']['active']) } : null,
    timings: { checksMs: num(tm['checksMs']), atomsMs: num(tm['atomsMs']), axeMs: num(tm['axeMs']), totalMs: num(tm['totalMs']) },
    truncated: raw['truncated'] === true,
    bytes: num(raw['bytes']),
    ua: str(raw['ua'], 300),
    ...(Array.isArray(raw['scrolledFrom']) && typeof raw['scrolledFrom'][0] === 'number' && typeof raw['scrolledFrom'][1] === 'number' ? { scrolledFrom: [raw['scrolledFrom'][0], raw['scrolledFrom'][1]] as [number, number] } : {}),
    ...(isObj(raw['botCheck']) && raw['botCheck']['found'] === true ? { botCheck: { found: true as const, signal: str(raw['botCheck']['signal'], 120) || 'a bot check' } } : {}),
    ...(raw['deviceClass'] === 'phone' || raw['deviceClass'] === 'tablet' || raw['deviceClass'] === 'laptop' || raw['deviceClass'] === 'desktop' ? { deviceClass: raw['deviceClass'] } : {}),
  };
}
