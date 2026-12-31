import { TEMPLATE_NAMES_LINE, TEMPLATE_TOKEN, hasUnknownTemplateToken, holdsReference } from '../control/step-schema.js';
import type { Check, Condition, JourneyStep, Predicate } from '../control/types.js';
import type { StepContext } from './types.js';

/** The data name prefix every name Hoʻike gives its test data starts with: what `{{data.prefix}}` stands for. */
export const DATA_NAME_PREFIX = 'Hoike QA';

// Templates (live-authoring "Templates"): a closed vocabulary, resolved on the server before dispatch.
//   {{gen.tag}}  {{gen.text:<prefix>}}  {{gen.date:+<n>d}}  {{gen.datetime:+<n>d@HH:MM}}
// and the documented names: {{journey_run.tag}} and its old name {{run.tag}} (the tag), {{data.prefix}} (the data name prefix) and
// {{today}} (as {{gen.date:+0d}}).
// Dates are the runner's own local dates: its browser runs on the same computer in the same time zone, so `today` is the app's today. On Hoʻike's own runner that is UTC.
// An unknown token never dispatches. Recording turns the tag back into its token, {{gen.tag}}.

/** The values tokens stand for. `gen.prefix` is the data name prefix; absent, the one Hoʻike names its data with (`Hoike QA`). */
export type TemplateValues = Omit<StepContext['templates'], 'gen'> & { gen: StepContext['templates']['gen'] & { prefix?: string } };

export class TemplateError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TemplateError';
  }
}

const TOKEN_GLOBAL = new RegExp(TEMPLATE_TOKEN.source, 'g');

/** The local date `days` after this moment, as YYYY-MM-DD. Counted in calendar days, so a day that is 23 or 25 hours long is one day. */
function localDate(from: Date, days = 0): string {
  const d = new Date(from.getFullYear(), from.getMonth(), from.getDate() + days, 12);
  const two = (n: number): string => String(n).padStart(2, '0');
  return `${String(d.getFullYear()).padStart(4, '0')}-${two(d.getMonth() + 1)}-${two(d.getDate())}`;
}

/** The value one valid token stands for. */
function valueOfToken(token: string, t: TemplateValues): string {
  const body = token.slice(2, -2);
  if (body === 'gen.tag' || body === 'journey_run.tag' || body === 'run.tag') return t.gen.tag;
  if (body === 'data.prefix') return t.gen.prefix ?? DATA_NAME_PREFIX;
  if (body === 'today') return localDate(t.gen.now());
  if (body.startsWith('gen.text:')) return `${body.slice('gen.text:'.length)} ${t.gen.tag}`;
  if (body.startsWith('gen.datetime:')) {
    const m = /^gen\.datetime:\+(\d{1,3})d@(\d{2}:\d{2})$/.exec(body)!;
    return `${localDate(t.gen.now(), Number(m[1]))}T${m[2]!}`;
  }
  const m = /^gen\.date:\+(\d{1,3})d$/.exec(body)!;
  return localDate(t.gen.now(), Number(m[1]));
}

/** Resolve every token in `text`. Throws TemplateError on an unknown or unclosed token. */
export function resolveText(text: string, t: TemplateValues): string {
  if (hasUnknownTemplateToken(text)) {
    const unknown = /\{\{[^{}\r\n]{0,60}(?:\}\})?/.exec(text.replace(TOKEN_GLOBAL, ''))?.[0] ?? '{{';
    throw new TemplateError(`${unknown} is not a template: ${TEMPLATE_NAMES_LINE}`);
  }
  return text.replace(TOKEN_GLOBAL, (token) => valueOfToken(token, t));
}

/** A tag shorter than this is never turned back into its token: it would corrupt ordinary text. */
export const MIN_RESTORE_LENGTH = 4;

/** Turn the tag back into its token (`Hoike QA hk3f9a1c` becomes `Hoike QA {{gen.tag}}`). Text already inside a token is left alone. */
export function restoreText(text: string, t: TemplateValues): string {
  const { tag } = t.gen;
  if (tag.length < MIN_RESTORE_LENGTH) return text;
  const restored = (s: string): string => s.split(tag).join('{{gen.tag}}');
  let out = '';
  let last = 0;
  for (const m of text.matchAll(TOKEN_GLOBAL)) {
    out += restored(text.slice(last, m.index)) + m[0];
    last = m.index + m[0].length;
  }
  return out + restored(text.slice(last));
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
  // A named secret stays a name, and so does what a mail holds: it is not resolved here, and nothing is restored into it.
  const mapped = holdsReference(step.event) ? payload : typeof payload === 'string' ? fn(payload) : Array.isArray(payload) ? payload.map((x) => (typeof x === 'string' ? fn(x) : x)) : payload;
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

/** The step with the tag turned back into its token (recording). */
export function restoreStepTemplates(step: JourneyStep, t: TemplateValues): JourneyStep {
  return mapStepStrings(step, (s) => restoreText(s, t));
}

/** A condition's strings resolved (story conditions, which carry tokens too). */
export function resolveConditionTemplates<C extends Condition | Check>(c: C, t: TemplateValues): C {
  return mapConditionStrings(c, (s) => resolveText(s, t));
}
