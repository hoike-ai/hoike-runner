import { z } from 'zod';
import { CUSTOM_DEVICE_LIMITS, DEVICE_NAMES } from './devices.js';
import { nearestName, squash } from './near.js';
import { GUARD_NAMES, LAYOUT_BETWEEN_KINDS, LAYOUT_RELATIONS, NATIVE_DIALOG_TYPES, SELECTOR_KINDS } from './types.js';

/** The longest a step may wait for its target (`guards.actionTimeoutMs`): the same ceiling as a `wait` condition. */
export const MAX_ACTION_TIMEOUT_MS = 120_000;

// One shared definition of a journey step, so the REST routes, the MCP tools and fix vetting agree.

export const EVENT_KINDS = [
  'click', 'type', 'fill', 'press', 'scroll', 'hover', 'navigate',
  'back', 'forward', 'select', 'fileSelect', 'key', 'systemEvent',
  // Live authoring.
  'setDate', 'check', 'uncheck', 'wait',
  // Escape hatches.
  'script', 'raw',
] as const;


// ---- Unknown fields are rejected, and the message names the nearest valid one ----
// A field the schema does not know used to be dropped without a word, so a step with `check: [...]` passed with no checks. Every object
// below refuses a key it does not list, and says what to write instead.

/** Names agents commonly write for a field, by their lower-case letters, and where the field really goes. */
type Advice = Record<string, string>;
const CHECKS = 'use "checks": [<condition>, ...] (the conditions are in get_vocabulary)';
const STEP_ADVICE: Advice = {
  check: CHECKS, assert: CHECKS, asserts: CHECKS, assertion: CHECKS, assertions: CHECKS, expect: CHECKS, expects: CHECKS, expected: CHECKS, verify: CHECKS, verifies: CHECKS, verification: CHECKS,
  waitfor: 'use "wait": { for: <condition>, timeoutMs?: <ms> }', waituntil: 'use "wait": { for: <condition>, timeoutMs?: <ms> }', until: 'use "wait": { for: <condition>, timeoutMs?: <ms> }',
  timeout: 'the time limit goes inside "wait": { for: <condition>, timeoutMs: <ms> }', timeoutms: 'the time limit goes inside "wait": { for: <condition>, timeoutMs: <ms> }',
  target: 'use "targetName" (the element\'s accessible name) or "selector"', name: 'use "targetName" (the element\'s accessible name)', element: 'use "targetName" (the element\'s accessible name)',
  kind: 'the action goes inside "event": { kind: "click" }', action: 'the action goes inside "event": { kind: "click" }', type: 'the action goes inside "event": { kind: "click" }', verb: 'the action goes inside "event": { kind: "click" }',
  payload: 'the value goes inside "event": { kind, payload }', value: 'the value goes inside "event": { kind, payload }', text: 'the value goes inside "event": { kind, payload }', input: 'the value goes inside "event": { kind, payload }',
  if: 'use "when": { if: <condition>, withinMs?: <ms> }', condition: 'use "when": { if: <condition> } to run the step only when something holds', onlyif: 'use "when": { if: <condition> }', skipif: 'use "when" with the condition that means "run it"', unless: 'use "when" with the condition that means "run it"',
  guard: 'use "guards": { "no-change": "off" }', ignore: 'use "guards": { "<guard>": "off" }',
  actiontimeoutms: 'how long a step waits for its target goes inside "guards": { "actionTimeoutMs": <ms> }', actiontimeout: 'how long a step waits for its target goes inside "guards": { "actionTimeoutMs": <ms> }',
  actionwait: 'how long a step waits for its target goes inside "guards": { "actionTimeoutMs": <ms> }',
  description: 'use "note" (at most 200 characters)', comment: 'use "note" (at most 200 characters)', caption: 'use "note" (at most 200 characters)', title: 'use "note" (at most 200 characters)', notes: 'use "note" (at most 200 characters)',
  role: 'a role goes inside "locator": { role }', region: 'a region goes inside "locator": { region }', ordinal: 'an ordinal goes inside "locator": { ordinal }',
  selectors: 'use "selector": { by, value }', css: 'use "selector": { by: "css", value }', record: 'record and savePoint: true are for take_step, not for a recorded step',
};
const EVENT_ADVICE: Advice = {
  targetname: 'targetName goes on the step, beside "event"', name: 'targetName goes on the step, beside "event"', target: 'targetName goes on the step, beside "event"', selector: 'selector goes on the step, beside "event"',
  value: 'use "payload"', text: 'use "payload"', input: 'use "payload"', action: 'use "kind"', type: 'use "kind"',
  checks: 'checks go on the step, beside "event"', wait: 'wait goes on the step, beside "event"', when: 'when goes on the step, beside "event"',
};
const WAIT_ADVICE: Advice = { timeout: 'use "timeoutMs" (milliseconds)', until: 'use "for": <condition>', condition: 'use "for": <condition>', cond: 'use "for": <condition>' };
const WHEN_ADVICE: Advice = { condition: 'use "if": <condition>', cond: 'use "if": <condition>', timeout: 'use "withinMs" (milliseconds)', timeoutms: 'use "withinMs" (milliseconds)', within: 'use "withinMs" (milliseconds)' };

function unknownField(key: string, what: string, valid: readonly string[], advice: Advice): string {
  const near = nearestName(key, valid);
  const tip = advice[squash(key)] ?? (near !== undefined ? `did you mean "${near}"?` : undefined);
  return `unknown field "${key}" on ${what}${tip !== undefined ? `: ${tip}` : ''}. ${what.charAt(0).toUpperCase()}${what.slice(1)} takes: ${valid.join(', ')}`;
}

/** A strict object whose unknown-key error names the field, the nearest valid one, and what the object takes. */
function hinted<T extends z.ZodRawShape>(shape: T, what: string, advice: Advice = {}) {
  const valid = Object.keys(shape);
  return z.object(shape, {
    errorMap: (issue, ctx) => (issue.code === z.ZodIssueCode.unrecognized_keys ? { message: issue.keys.map((k) => unknownField(k, what, valid, advice)).join('; ') } : { message: ctx.defaultError }),
  }).strict();
}

/** A union of strict objects told apart by `kind`, with a message that names the kinds when it is wrong. */
function byKind<O extends [z.ZodDiscriminatedUnionOption<'kind'>, ...Array<z.ZodDiscriminatedUnionOption<'kind'>>]>(options: O, what: string) {
  const valid = options.map((o) => (o.shape.kind as z.ZodLiteral<string>).value);
  return z.discriminatedUnion('kind', options, {
    errorMap: (issue, ctx) => {
      if (issue.code !== z.ZodIssueCode.invalid_union_discriminator) return { message: ctx.defaultError };
      const got = typeof (ctx.data as { kind?: unknown } | undefined)?.kind === 'string' ? (ctx.data as { kind: string }).kind : undefined;
      const near = got !== undefined ? nearestName(got, valid) : undefined;
      return { message: got === undefined ? `${what} needs a kind: ${valid.join(', ')}` : `unknown ${what} kind "${got}"${near !== undefined ? `: did you mean "${near}"?` : ''}. The kinds are: ${valid.join(', ')}` };
    },
  });
}

// ---- Templates (live-authoring "Templates"): a closed vocabulary, resolved on the server before dispatch. ----

// The documented names are aliases, read where a step is parsed: `{{journey_run.tag}}` and its old name `{{run.tag}}`
// stand for `{{gen.tag}}`, `{{data.prefix}}` for the data name prefix and `{{today}}` for `{{gen.date:+0d}}`. A stored step keeps what it says.
const TOKEN_BODY =
  '(?:gen\\.tag|gen\\.text:[^{}\\r\\n]{1,60}|gen\\.date:\\+\\d{1,3}d|gen\\.datetime:\\+\\d{1,3}d@(?:[01]\\d|2[0-3]):[0-5]\\d|journey_run\\.tag|run\\.tag|data\\.prefix|today)';

/** What an unknown template token is told: every name a step may use. */
export const TEMPLATE_NAMES_LINE = 'allowed are {{journey_run.tag}} (or {{gen.tag}}, or the old {{run.tag}}), {{data.prefix}}, {{today}}, {{gen.text:<prefix>}}, {{gen.date:+<n>d}}, {{gen.datetime:+<n>d@HH:MM}}';

/** One valid template token, for example `{{gen.tag}}` or `{{gen.date:+14d}}`. */
export const TEMPLATE_TOKEN = new RegExp(`\\{\\{${TOKEN_BODY}\\}\\}`);
const TEMPLATE_TOKEN_G = new RegExp(TEMPLATE_TOKEN.source, 'g');

/** True when `text` holds a `{{` that is not part of a valid template token (an unknown or unclosed token). */
export function hasUnknownTemplateToken(text: string): boolean {
  return text.replace(TEMPLATE_TOKEN_G, '').includes('{{');
}

/** A named secret, as the whole of what a fill or type step types. It is not a template: nothing but the browser's own wall ever turns it into its value (`secrets/named-secrets.ts`). */
export const SECRET_REF = /^\{\{secret\.([a-z][a-z0-9_]{0,59})\}\}$/;

/** The name of the secret this event types, when it types one. A secret beside other text, or in any other kind of step, is not one and stays an unknown token. */
export const secretNameIn = (event: { kind: string; payload?: unknown }): string | undefined =>
  ((event.kind === 'fill' || event.kind === 'type') && typeof event.payload === 'string' ? SECRET_REF.exec(event.payload)?.[1] : undefined);

/** What a step may use of the mail sent to the job's own test account: the code in it, or a link. */
export type InboxWant = { want: 'code' } | { want: 'link'; /** The start of the link's path, for a mail with several. */ path?: string };

/** The code of the newest mail, as the whole of what a fill or type step types. Like a secret's name, it is no template: only the browser's own wall ever turns it into its value. */
export const INBOX_CODE = '{{inbox.code}}';
/** A link of the newest mail, as the whole address of a navigate step: `{{inbox.link}}`, or `{{inbox.link:/verify}}` for the one whose path starts so. */
const INBOX_LINK = /^\{\{inbox\.link(?::(\/[^\s{}?#]{0,199}))?\}\}$/;

/** What this event uses of a mail, when it does. A reference beside other text, or in any other kind of step, is not one and stays an unknown token. */
export function inboxWantIn(event: { kind: string; payload?: unknown }): InboxWant | undefined {
  if (typeof event.payload !== 'string') return undefined;
  if (event.kind === 'fill' || event.kind === 'type') return event.payload === INBOX_CODE ? { want: 'code' } : undefined;
  const link = event.kind === 'navigate' ? INBOX_LINK.exec(event.payload) : null;
  return link === null ? undefined : { want: 'link', ...(link[1] !== undefined ? { path: link[1] } : {}) };
}

/** Whether this event's payload stands for a value that only the browser's own wall knows: a named secret, or what a mail holds. Nothing else reads it, fills it in or reports it. */
export const holdsReference = (event: { kind: string; payload?: unknown }): boolean => secretNameIn(event) !== undefined || inboxWantIn(event) !== undefined;

/** The secret names these steps type, once each, in the order they first appear. Names only: a value is never in a step. */
export function secretNamesOf(steps: readonly { event: { kind: string; payload?: unknown } }[]): string[] {
  const names: string[] = [];
  for (const s of steps) {
    const name = secretNameIn(s.event);
    if (name !== undefined && !names.includes(name)) names.push(name);
  }
  return names;
}

/** A string that may hold template tokens, and only valid ones. */
export const templatedString = (max = 500, min = 0) =>
  z.string().min(min).max(max).refine((t) => !hasUnknownTemplateToken(t), { message: `unknown template token; ${TEMPLATE_NAMES_LINE}` });

/** Every condition kind `conditionSchema` accepts. `any` holds predicates; the others are predicates. */
export const CONDITION_KINDS = ['url', 'text', 'textLoose', 'element', 'dialog', 'value', 'request', 'nativeDialog', 'layout', 'size', 'stepRan', 'matched', 'any'] as const;

export const STEP_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,39}$/;
/**
 * A check id: a slug like a step id, or the `<stepId>.c<n>` Hoʻike fills in for a check without one (journey versions, architect 2.5 "Stable
 * ids"). `matched` names a check by it (`in`).
 */
export const CHECK_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,39}(?:\.c[1-9][0-9]{0,3})?$/;

export const landmarkSchema = hinted({ role: z.string().min(1), name: z.string().min(1).optional() }, 'a landmark');

/** Strict: unknown keys are rejected, an empty locator is rejected, an ordinal is a positive integer. */
export const targetLocatorSchema = hinted({
    role: z.string().min(1).optional(),
    region: z.array(landmarkSchema).optional(),
    ordinal: z.number().int().min(1).optional(),
  }, 'a locator')
  .refine((l) => l.role !== undefined || l.region !== undefined || l.ordinal !== undefined, { message: 'a locator needs a role, a region or an ordinal' });


// ---- Conditions and checks (live-authoring "Conditions") ----

export const stepIdSchema = z.string().regex(STEP_ID_PATTERN, 'a step id is a lower-case slug (a-z, 0-9, -), at most 40 characters');
export const checkIdSchema = z.string().regex(CHECK_ID_PATTERN, 'a check id is a lower-case slug (a-z, 0-9, -), at most 40 characters, or <stepId>.c<n>');

const cStr = templatedString(500);
const cStrNE = templatedString(500, 1);
const conditionRegionSchema = z.array(landmarkSchema).max(6);
/** The element a layout or size condition is about: a name and an optional locator, as an `element` condition has. */
const targetRefSchema = hinted({ targetName: cStrNE, locator: targetLocatorSchema.optional() }, 'a target ({ targetName, locator? })');

/** Every predicate kind, as strict objects. `extra` adds the check fields (id, label) to each. */
const predicateObjects = (extra: z.ZodRawShape) =>
  [
    hinted({ kind: z.literal('url'), is: cStr.optional(), pattern: cStr.optional(), contains: cStr.optional(), ...extra }, 'a url condition'),
    hinted({ kind: z.literal('text'), contains: cStrNE, gone: z.boolean().optional(), region: conditionRegionSchema.optional(), inFields: z.boolean().optional(), ...extra }, 'a text condition'),
    hinted({
      kind: z.literal('textLoose'),
      allOf: z.array(cStrNE).max(20).optional(),
      anyOf: z.array(cStrNE).max(20).optional(),
      noneOf: z.array(cStrNE).max(20).optional(),
      minWords: z.number().int().min(1).max(10_000).optional(),
      region: conditionRegionSchema.optional(),
      inFields: z.boolean().optional(),
      ...extra,
    }, 'a textLoose condition'),
    hinted({
      kind: z.literal('element'),
      targetName: cStrNE,
      locator: targetLocatorSchema.optional(),
      state: z.enum(['present', 'absent', 'enabled', 'disabled', 'checked', 'unchecked', 'expanded', 'collapsed']),
      ...extra,
    }, 'an element condition'),
    hinted({ kind: z.literal('dialog'), name: cStr.optional(), state: z.enum(['open', 'closed']), ...extra }, 'a dialog condition'),
    hinted({ kind: z.literal('value'), targetName: cStrNE, locator: targetLocatorSchema.optional(), equals: cStr.optional(), contains: cStr.optional(), ...extra }, 'a value condition'),
    hinted({ kind: z.literal('request'), method: z.string().min(1).max(10).optional(), path: cStrNE, outcome: z.enum(['ok', 'failed', 'none']), ...extra }, 'a request condition'),
    hinted({ kind: z.literal('nativeDialog'), type: z.enum(NATIVE_DIALOG_TYPES).optional(), contains: cStrNE.optional(), seen: z.boolean().optional(), ...extra }, 'a nativeDialog condition'),
    hinted({
      kind: z.literal('layout'),
      a: targetRefSchema,
      b: targetRefSchema,
      relation: z.enum(LAYOUT_RELATIONS),
      between: z.array(z.enum(LAYOUT_BETWEEN_KINDS)).min(1).max(LAYOUT_BETWEEN_KINDS.length).optional(),
      maxGapPx: z.number().min(0).max(10_000).optional(),
      tolerancePx: z.number().min(0).max(1_000).optional(),
      ...extra,
    }, 'a layout condition'),
    hinted({
      kind: z.literal('size'),
      target: targetRefSchema,
      minWidthPx: z.number().min(0).max(10_000).optional(),
      minHeightPx: z.number().min(0).max(10_000).optional(),
      maxLines: z.number().int().min(1).max(100).optional(),
      ...extra,
    }, 'a size condition'),
    hinted({ kind: z.literal('stepRan'), stepId: stepIdSchema, ran: z.boolean().optional(), ...extra }, 'a stepRan condition'),
    hinted({ kind: z.literal('matched'), stepId: stepIdSchema, branch: z.number().int().min(1).max(20), in: checkIdSchema.optional(), ...extra }, 'a matched condition'),
  ] as const;

type AnyPredicateInput = { kind: string } & Record<string, unknown>;

/** The cross-field rules a single object schema cannot say. Returns a message, or undefined when the predicate is well formed. */
function predicateProblem(p: AnyPredicateInput): string | undefined {
  const set = (k: string) => p[k] !== undefined;
  if (p.kind === 'url') return [set('is'), set('pattern'), set('contains')].filter(Boolean).length === 1 ? undefined : 'a url condition needs exactly one of is, pattern or contains';
  if (p.kind === 'value') return [set('equals'), set('contains')].filter(Boolean).length === 1 ? undefined : 'a value condition needs exactly one of equals or contains';
  if (p.kind === 'layout') {
    if (set('between') && p['relation'] !== 'adjacent') return 'between only goes with the adjacent relation';
    if (Array.isArray(p['between']) && new Set(p['between']).size !== p['between'].length) return 'between lists a kind twice';
    if (set('tolerancePx') && (p['relation'] === 'before' || p['relation'] === 'after' || p['relation'] === 'adjacent')) return 'tolerancePx is the slack on a box edge: it goes with above, below, leftOf or rightOf, not before, after or adjacent';
    if (set('maxGapPx') && (p['relation'] === 'before' || p['relation'] === 'after')) return 'maxGapPx measures the space between the boxes: it goes with above, below, leftOf, rightOf or adjacent, not before or after';
    return undefined;
  }
  if (p.kind === 'size') return set('minWidthPx') || set('minHeightPx') || set('maxLines') ? undefined : 'a size condition needs minWidthPx, minHeightPx or maxLines';
  if (p.kind === 'textLoose') return set('allOf') || set('anyOf') || set('noneOf') || set('minWords') ? undefined : 'a textLoose condition needs allOf, anyOf, noneOf or minWords';
  return undefined;
}

function buildCondition(extra: z.ZodRawShape) {
  const [url, text, textLoose, element, dialog, value, request, nativeDialog, layout, size, stepRan, matched] = predicateObjects(extra);
  // Predicates inside `any` carry no check fields: the id and label belong to the `any` itself.
  const [iUrl, iText, iTextLoose, iElement, iDialog, iValue, iRequest, iNativeDialog, iLayout, iSize, iStepRan, iMatched] = predicateObjects({});
  const inner = byKind([iUrl, iText, iTextLoose, iElement, iDialog, iValue, iRequest, iNativeDialog, iLayout, iSize, iStepRan, iMatched], 'condition').superRefine((p, ctx) => {
    const problem = predicateProblem(p as AnyPredicateInput);
    if (problem) ctx.addIssue({ code: z.ZodIssueCode.custom, message: problem });
  });
  const anyOf = hinted({ kind: z.literal('any'), of: z.array(inner).min(1).max(20), ...extra }, 'an any condition');
  return byKind([url, text, textLoose, element, dialog, value, request, nativeDialog, layout, size, stepRan, matched, anyOf], 'condition').superRefine((c, ctx) => {
    const problem = predicateProblem(c as AnyPredicateInput);
    if (problem) ctx.addIssue({ code: z.ZodIssueCode.custom, message: problem });
  });
}

/** One predicate, or `{ kind: 'any', of: [...] }` with no nesting. Strict: unknown keys are rejected. */
export const conditionSchema = buildCondition({});

/** A condition plus an optional `id` (reported as `step:<id>`) and a plain-words `label`. */
export const checkSchema = buildCondition({ id: checkIdSchema.optional(), label: z.string().min(1).max(200).optional() });

export const stepWhenSchema = hinted({ if: conditionSchema, withinMs: z.number().int().min(0).max(15_000).optional() }, 'when', WHEN_ADVICE);
export const stepWaitSchema = hinted({ for: conditionSchema, timeoutMs: z.number().int().min(1).max(120_000).optional() }, 'wait', WAIT_ADVICE);
export const savePointSchema = hinted({ url: z.string().min(1).max(500), route: z.string().min(1).max(500) }, 'a save point');
export const allowSchema = z.array(z.enum(['no-change', 'failed-request'])).max(2);

// ---- Guard overrides and selector targets ----

export const guardModeSchema = z.enum(['on', 'warn', 'off']);

/** `{ "no-change": "off", "write-not-allowed": "on", strict: true }`. Strict: an unknown guard name is rejected. */
export const guardSettingsSchema = hinted(
  {
    ...Object.fromEntries(GUARD_NAMES.map((g) => [g, guardModeSchema.optional()])),
    strict: z.boolean().optional(),
    actionTimeoutMs: z.number().int().min(0).max(MAX_ACTION_TIMEOUT_MS).optional(),
  } as Record<(typeof GUARD_NAMES)[number], z.ZodOptional<typeof guardModeSchema>> & { strict: z.ZodOptional<z.ZodBoolean>; actionTimeoutMs: z.ZodOptional<z.ZodNumber> },
  'guards',
);

export const selectorSchema = hinted({ by: z.enum(SELECTOR_KINDS), value: templatedString(500, 1), name: templatedString(500, 1).optional(), exact: z.boolean().optional() }, 'a selector');

/**
 * How a step answers a native dialog: `"accept"`, `"dismiss"`, or `{ accept, text? }` (a prompt's answer, templated).
 * Strict: an unknown key is refused.
 */
export const dialogAnswerSchema = z.union([z.enum(['accept', 'dismiss']), hinted({ accept: z.boolean(), text: templatedString(500).optional() }, 'a dialog answer')]);

/** A capture point (design reviewer, phase 2): `{ name?, state? }`. Only a capture context may carry one (see `journeyStepSchema`). */
export const capturePointSchema = hinted({ name: z.string().min(1).max(80).optional(), state: z.string().min(1).max(40).optional() }, 'a capture point');

/** The optional fields a live-authoring step adds to today's step (shared by the route and MCP flavours). */
const liveStepFields = {
  id: stepIdSchema.optional(),
  when: stepWhenSchema.optional(),
  wait: stepWaitSchema.optional(),
  checks: z.array(checkSchema).max(10).optional(),
  allow: allowSchema.optional(),
  guards: guardSettingsSchema.optional(),
  selector: selectorSchema.optional(),
  fragile: z.boolean().optional(),
  dialog: dialogAnswerSchema.optional(),
  capture: capturePointSchema.optional(),
  savePoint: savePointSchema.optional(),
  note: z.string().max(200).optional(),
};

// ---- Journey-level fields ----

export const deviceSchema = z.union([
  // Any agent-browser device name; the verified names are suggestions. A leading dash is never a name.
  z.string().min(1).max(60).regex(/^[^-\s]/, 'a device name cannot start with a dash'),
  z.object({
    width: z.number().int().min(CUSTOM_DEVICE_LIMITS.width.min).max(CUSTOM_DEVICE_LIMITS.width.max),
    height: z.number().int().min(CUSTOM_DEVICE_LIMITS.height.min).max(CUSTOM_DEVICE_LIMITS.height.max),
    scale: z.number().min(CUSTOM_DEVICE_LIMITS.scale.min).max(CUSTOM_DEVICE_LIMITS.scale.max).optional(),
    mobile: z.boolean().optional(),
    touch: z.boolean().optional(),
    userAgent: z.string().min(1).max(500).optional(),
  }).strict(),
]);

/** Page emulation: the one shape routes, tools and the manager share (`EmulationSettings` in core/driver.ts). Cast once at the call site (L0-6). */
export const emulationSchema = z
  .object({
    colorScheme: z.enum(['light', 'dark']).optional(),
    reducedMotion: z.boolean().optional(),
    geolocation: z.object({ latitude: z.number().min(-90).max(90), longitude: z.number().min(-180).max(180) }).strict().nullable().optional(),
    offline: z.boolean().optional(),
  })
  .strict();

/** Kinds that need a step's own page read, so a story or an intent cannot be judged by them: refused there, as `validateStep` refuses them outside checks. */
const PAGE_READ_KINDS: ReadonlySet<string> = new Set(['layout', 'size']);
export const refuseLayoutKinds = (c: { kind: string; of?: Array<{ kind: string }> }, ctx: z.RefinementCtx): void => {
  for (const p of c.kind === 'any' ? (c.of ?? []) : [c]) {
    if (PAGE_READ_KINDS.has(p.kind)) ctx.addIssue({ code: z.ZodIssueCode.custom, message: `a ${p.kind} condition can only be used in a step's checks: a story or an intent has no step to measure the page for` });
  }
};
export const storySchema = z.object({ narrative: z.string().min(1).max(2000), doneWhen: z.array(conditionSchema.superRefine(refuseLayoutKinds)).max(10) }).strict();
/** A journey's write mode. `open` runs on a runner, never in Hoʻike's own process. */
export const journeyWriteModeSchema = z.enum(['none', 'open']);
export const CAPTURE_LEVELS = ['light', 'full', 'review'] as const;
export const captureLevelSchema = z.enum(CAPTURE_LEVELS);

/** Template tokens in a step's own text (payload, target name) must come from the closed vocabulary. */
function checkStepTemplates(s: { event: { kind: string; payload?: unknown }; targetName?: string | undefined }, ctx: z.RefinementCtx): void {
  const bad = (text: unknown): boolean => typeof text === 'string' && hasUnknownTemplateToken(text);
  const payload = s.event.payload;
  if ((!holdsReference(s.event) && bad(payload)) || (Array.isArray(payload) && payload.some(bad))) ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'unknown template token in the payload', path: ['event', 'payload'] });
  if (bad(s.targetName)) ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'unknown template token in the target name', path: ['targetName'] });
}

/** Design reviewer, phase 2 (DR-L0-13): a capture point belongs to a capture-set recipe. No capture context exists in phase 1, so every step schema below refuses it. */
function refuseCapturePoint(s: { capture?: unknown }, ctx: z.RefinementCtx): void {
  if (s.capture !== undefined) ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'a capture point ("capture") is allowed only in a capture-set recipe, which arrives in phase 2', path: ['capture'] });
}

const needsTargetName = (s: { targetName?: string | undefined; locator?: unknown }): boolean => s.locator === undefined || s.targetName !== undefined;
const NEEDS_NAME = { message: 'a locator needs a targetName', path: ['locator'] };

const journeyStep = () =>
  hinted(
    {
      event: hinted({ kind: z.enum(EVENT_KINDS), target: hinted({ ref: z.string() }, 'an event target').optional(), payload: z.unknown().optional() }, 'a step\'s event', EVENT_ADVICE),
      targetName: z.string().optional(),
      locator: targetLocatorSchema.optional(),
      ...liveStepFields,
    },
    'a step',
    STEP_ADVICE,
  )
  .refine(needsTargetName, NEEDS_NAME)
  .superRefine(checkStepTemplates);

/** One journey step. A capture point is refused (phase 2). */
export const journeyStepSchema = journeyStep().superRefine(refuseCapturePoint);
/** The same, for a capture context (a capture-set recipe, a state recipe or a capture target). Not wired to any route until phase 2. */
export const captureContextStepSchema = journeyStep();

/** The MCP flavour: the event kind is a free string (the route vets it). A field it does not list is refused, never dropped. */
const mcpStep = () =>
  hinted(
    {
      event: hinted({ kind: z.string().min(1), target: hinted({ ref: z.string() }, 'an event target').optional(), payload: z.unknown().optional() }, 'a step\'s event', EVENT_ADVICE),
      targetName: z.string().optional(),
      locator: targetLocatorSchema.optional(),
      ...liveStepFields,
    },
    'a step',
    STEP_ADVICE,
  )
  .refine(needsTargetName, NEEDS_NAME)
  .superRefine(checkStepTemplates);

export const mcpStepSchema = mcpStep().superRefine(refuseCapturePoint);
/** The MCP flavour for a capture context (phase 2). */
export const captureContextMcpStepSchema = mcpStep();
