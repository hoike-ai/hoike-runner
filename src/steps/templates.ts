import { TEMPLATE_NAMES_LINE, TEMPLATE_TOKEN, hasUnknownTemplateToken, secretNameIn } from '../control/step-schema.js';
import type { Check, Condition, JourneyStep, Predicate } from '../control/types.js';
import type { StepContext } from './types.js';

/** The data name prefix every name Hoʻike gives its test data starts with: what `{{data.prefix}}` stands for. */
export const DATA_NAME_PREFIX = 'Hoike QA';

// Templates (live-authoring "Templates"): a closed vocabulary, resolved on the server before dispatch.
//   {{fixture.<output>}}  {{gen.tag}}  {{gen.text:<prefix>}}  {{gen.date:+<n>d}}  {{gen.datetime:+<n>d@HH:MM}}
// and the documented names: {{journey_run.tag}} and its old name {{run.tag}} (the tag), {{data.prefix}} (the data
// name prefix) and {{today}} (as {{gen.date:+0d}}: the role's browser runs in the pod's zone, UTC).
// An unknown token never dispatches (invariant 17). Recording turns fixture literals and the tag back into tokens, as {{gen.tag}}.

/** The values tokens stand for. `gen.prefix` is the data name prefix; absent, the one Hoʻike names its data with (`Hoike QA`). */
export type TemplateValues = Omit<StepContext['templates'], 'gen'> & { gen: StepContext['templates']['gen'] & { prefix?: string } };

export class TemplateError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TemplateError';
  }
}

const TOKEN_GLOBAL = new RegExp(TEMPLATE_TOKEN.source, 'g');
const DAY_MS = 86_400_000;

const isoDate = (d: Date): string => d.toISOString().slice(0, 10);

/** The value one valid token stands for. Throws TemplateError for a fixture output this run does not have. */
function valueOfToken(token: string, t: TemplateValues): string {
  const body = token.slice(2, -2);
  if (body === 'gen.tag' || body === 'journey_run.tag' || body === 'run.tag') return t.gen.tag;
  if (body === 'data.prefix') return t.gen.prefix ?? DATA_NAME_PREFIX;
  if (body === 'today') return isoDate(t.gen.now());
  if (body.startsWith('gen.text:')) return `${body.slice('gen.text:'.length)} ${t.gen.tag}`;
  if (body.startsWith('gen.datetime:')) {
    const m = /^gen\.datetime:\+(\d{1,3})d@(\d{2}:\d{2})$/.exec(body)!;
    return `${isoDate(new Date(t.gen.now().getTime() + Number(m[1]) * DAY_MS))}T${m[2]!}`;
  }
  if (body.startsWith('gen.date:')) {
    const m = /^gen\.date:\+(\d{1,3})d$/.exec(body)!;
    return isoDate(new Date(t.gen.now().getTime() + Number(m[1]) * DAY_MS));
  }
  const key = body.slice('fixture.'.length);
  const v = t.fixture[key];
  if (v === undefined) {
    const have = Object.keys(t.fixture);
    throw new TemplateError(`${token} has no value: this session's fixture produced ${have.length > 0 ? have.join(', ') : 'no outputs'}`);
  }
  return v;
}

/** Resolve every token in `text`. Throws TemplateError on an unknown or unclosed token, or a fixture output that does not exist. */
export function resolveText(text: string, t: TemplateValues): string {
  if (hasUnknownTemplateToken(text)) throw new TemplateError(`unknown template token: ${TEMPLATE_NAMES_LINE}`);
  return text.replace(TOKEN_GLOBAL, (token) => valueOfToken(token, t));
}

/** Values shorter than this are never turned back into tokens: a one-digit id would corrupt ordinary text. */
export const MIN_RESTORE_LENGTH = 4;

const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** The pairs recording rewrites, longest value first: every fixture output, then the tag. */
function restorePairs(t: TemplateValues): Array<{ value: string; token: string }> {
  const pairs = Object.entries(t.fixture)
    .filter(([, v]) => v.length >= MIN_RESTORE_LENGTH)
    .map(([k, value]) => ({ value, token: `{{fixture.${k}}}` }));
  if (t.gen.tag.length >= MIN_RESTORE_LENGTH) pairs.push({ value: t.gen.tag, token: '{{gen.tag}}' });
  // Longest first; a stable order for equal lengths and equal values (the first output wins).
  return pairs.map((p, i) => ({ p, i })).sort((a, b) => b.p.value.length - a.p.value.length || a.i - b.i).map((x) => x.p);
}

/**
 * Turn literals that contain a fixture output or the tag back into tokens, longest match first
 * (`Hoike QA hk3f9a1c` becomes `{{fixture.group.name}}`). Text already inside a token is left alone.
 */
export function restoreText(text: string, t: TemplateValues): string {
  const pairs = restorePairs(t);
  if (pairs.length === 0 || text === '') return text;
  const byValue = new Map<string, string>();
  for (const p of pairs) if (!byValue.has(p.value)) byValue.set(p.value, p.token);
  const re = new RegExp([...byValue.keys()].map(escapeRe).join('|'), 'g');
  let out = '';
  let last = 0;
  for (const m of text.matchAll(TOKEN_GLOBAL)) {
    out += text.slice(last, m.index).replace(re, (v) => byValue.get(v)!);
    out += m[0];
    last = m.index + m[0].length;
  }
  return out + text.slice(last).replace(re, (v) => byValue.get(v)!);
}

type Fn = (s: string) => string;

/** Map every templated string of one predicate (never keys, ids, locators, regions or methods). */
function mapPredicate<P extends Predicate>(p: P, fn: Fn): P {
  const o = p as Predicate;
  switch (o.kind) {
    case 'url':
      return { ...o, ...(o.is !== undefined ? { is: fn(o.is) } : {}), ...(o.pattern !== undefined ? { pattern: fn(o.pattern) } : {}), ...(o.contains !== undefined ? { contains: fn(o.contains) } : {}) } as P;
    case 'text':
      return { ...o, contains: fn(o.contains) } as P;
    case 'textLoose':
      return {
        ...o,
        ...(o.allOf !== undefined ? { allOf: o.allOf.map(fn) } : {}),
        ...(o.anyOf !== undefined ? { anyOf: o.anyOf.map(fn) } : {}),
        ...(o.noneOf !== undefined ? { noneOf: o.noneOf.map(fn) } : {}),
      } as P;
    case 'element':
      return { ...o, targetName: fn(o.targetName) } as P;
    case 'dialog':
      return { ...o, ...(o.name !== undefined ? { name: fn(o.name) } : {}) } as P;
    case 'value':
      return { ...o, targetName: fn(o.targetName), ...(o.equals !== undefined ? { equals: fn(o.equals) } : {}), ...(o.contains !== undefined ? { contains: fn(o.contains) } : {}) } as P;
    case 'request':
      return { ...o, path: fn(o.path) } as P;
    case 'nativeDialog':
      return { ...o, ...(o.contains !== undefined ? { contains: fn(o.contains) } : {}) } as P;
    case 'layout':
      return { ...o, a: { ...o.a, targetName: fn(o.a.targetName) }, b: { ...o.b, targetName: fn(o.b.targetName) } } as P;
    case 'size':
      return { ...o, target: { ...o.target, targetName: fn(o.target.targetName) } } as P;
    case 'stepRan':
    case 'matched':
      return o as P;
  }
}

/** Map every templated string of a condition or check (the check's id and label stay as written). */
export function mapConditionStrings<C extends Condition | Check>(c: C, fn: Fn): C {
  if (c.kind === 'any') return { ...c, of: c.of.map((p) => mapPredicate(p, fn)) } as C;
  return mapPredicate(c as Predicate, fn) as unknown as C;
}

/**
 * Map every templated string of a step: a string payload (or each string of an array payload), the target name and
 * every condition string in `when`, `wait` and `checks`. The one traversal resolve and restore share.
 */
export function mapStepStrings(step: JourneyStep, fn: Fn): JourneyStep {
  const payload = step.event.payload;
  // A named secret stays a name: it is not resolved here, and nothing is restored into it.
  const mapped = secretNameIn(step.event) !== undefined ? payload : typeof payload === 'string' ? fn(payload) : Array.isArray(payload) ? payload.map((x) => (typeof x === 'string' ? fn(x) : x)) : payload;
  return {
    ...step,
    event: { ...step.event, ...(step.event.payload !== undefined ? { payload: mapped } : {}) },
    ...(step.targetName !== undefined ? { targetName: fn(step.targetName) } : {}),
    ...(step.when !== undefined ? { when: { ...step.when, if: mapConditionStrings(step.when.if, fn) } } : {}),
    ...(step.wait !== undefined ? { wait: { ...step.wait, for: mapConditionStrings(step.wait.for, fn) } } : {}),
    ...(step.checks !== undefined ? { checks: step.checks.map((c) => mapConditionStrings(c, fn)) } : {}),
    ...(typeof step.dialog === 'object' && step.dialog.text !== undefined ? { dialog: { ...step.dialog, text: fn(step.dialog.text) } } : {}),
  };
}

/** The step with every template token resolved. Throws TemplateError. */
export function resolveStepTemplates(step: JourneyStep, t: TemplateValues): JourneyStep {
  return mapStepStrings(step, (s) => resolveText(s, t));
}

/** The step with fixture literals and the tag turned back into tokens (recording). */
export function restoreStepTemplates(step: JourneyStep, t: TemplateValues): JourneyStep {
  return mapStepStrings(step, (s) => restoreText(s, t));
}

/** A condition's strings resolved (story conditions, which carry tokens too). */
export function resolveConditionTemplates<C extends Condition | Check>(c: C, t: TemplateValues): C {
  return mapConditionStrings(c, (s) => resolveText(s, t));
}
