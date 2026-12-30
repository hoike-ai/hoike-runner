import { z } from 'zod';
import { deviceSchema, dialogAnswerSchema, emulationSchema, guardSettingsSchema, journeyStepSchema, savePointSchema, storySchema, targetLocatorSchema } from '../control/step-schema.js';
import type { DeviceSpec, DialogAnswer, GuardSettings, JourneyStep, SavePoint, Story, TargetLocator } from '../control/types.js';
import type { EmulationSettings, NetworkEntry, StorageRead } from '../core/driver.js';
import type { ResolvedTarget } from '../screens/identity.js';
import { INSPECT_VERBS } from '../session/inspect-target.js';
import { EXTRA_NAMES, type ChangeSummary, type ProposedCheck, type ScreenExtras, type ScreenView, type StepOutcome, type StoryProgress } from '../steps/types.js';
import { countSchema, idSchema, objectOf, sha256Schema, timeSchema, type SchemaOf } from './parts.js';
import { candidateFields, checkOutcome, diff, guardSkip, matchedBranch, nativeDialog, lookSchema, observation, page, visitsSchema, write, type PageElement, type ReportedObservation, type Visit } from './result.js';
import { box, engineEvent, landmark, refusedAddress, sizeSchema } from './shared.js';
import { CONTRACT_VERSION } from './version.js';

// A live session: a claimed job of kind `session`, then commands to it, each with one answer. The runner keeps the browser and nothing else. The
// draft, undo and who may do what are Hoʻike's, so a command carries what the runner needs of them (which steps ran, what the tokens stand for).

const step = journeyStepSchema as unknown as SchemaOf<JourneyStep>;
const story = storySchema as unknown as SchemaOf<Story>;
const savePoint = savePointSchema as unknown as SchemaOf<SavePoint>;

// ---------------------------------------------------------------- commands

export const SESSION_LIMITS = { stepsPerCommand: 50, pictureBytes: 5 * 1024 * 1024 } as const;

const keyed = {
  contract: z.literal(CONTRACT_VERSION),
  jobId: idSchema,
  leaseId: idSchema,
  /** A command that arrives twice is done once: the second is given the first one's answer. */
  commandId: idSchema,
};
/** What the `{{gen.*}}` tokens stand for. Never a secret. */
const templates = z.object({ tag: z.string().min(1).max(40) }).strict();
const look = {
  detail: z.enum(['summary', 'normal', 'full']).optional(),
  extras: z.array(z.enum(EXTRA_NAMES)).max(EXTRA_NAMES.length).optional(),
  /** Says whether the story's conditions hold on the page. */
  story: story.optional(),
};
/** The steps that count as having run, in place of the runner's own list (after an undo, or a resume; Hoʻike names a step only once it has kept it). */
const ran = z.array(z.string().min(1).max(200)).max(5000).optional();

/** Opens the browser (the first command of a session), or goes to an address in it. Default: the target's base address. */
const openCommand = z.object({
  ...keyed, kind: z.literal('open'), templates: templates.optional(),
  at: z.union([z.object({ url: z.string().min(1).max(2000) }).strict(), z.object({ savePoint }).strict()]).optional(),
}).strict();

const executeCommand = z.object({
  ...keyed, kind: z.literal('execute'), templates, ...look,
  steps: z.array(step).min(1).max(SESSION_LIMITS.stepsPerCommand),
  continueOnFailure: z.boolean().optional(),
  ran,
  /** In place of the job's. */
  guards: (guardSettingsSchema as unknown as SchemaOf<GuardSettings>).optional(),
  dialogPolicy: (dialogAnswerSchema as unknown as SchemaOf<DialogAnswer>).optional(),
  /** `auto`: when a step failed or the route changed. */
  picture: z.enum(['auto', 'always', 'never']).optional(),
  /** Proposes layout checks for the elements the steps touched. */
  suggestChecks: z.boolean().optional(),
}).strict();

const observeCommand = z.object({
  ...keyed, kind: z.literal('observe'), ...look, templates: templates.optional(), picture: z.boolean().optional(), ran,
  /** The page the last step ended on was read a moment ago: show that, do not read it again. */
  reuse: z.boolean().optional(),
  /** Proposes layout checks for the elements earlier steps touched on this page. */
  touched: z.array(z.object({ stepIndex: countSchema, targetName: z.string().min(1).max(500), locator: (targetLocatorSchema as unknown as SchemaOf<TargetLocator>).optional() }).strict()).max(200).optional(),
}).strict();

/** Which element to ask about, in one of the ways a step can name one. */
const inspectTarget = z.object({
  name: z.string().min(1).max(500).optional(), role: z.string().min(1).max(100).optional(),
  region: z.array(landmark).max(20).optional(), ordinal: countSchema.optional(), exact: z.boolean().optional(),
  selector: z.string().min(1).max(1000).optional(), ref: z.string().min(1).max(40).optional(),
  text: z.string().min(1).max(500).optional(), label: z.string().min(1).max(500).optional(), placeholder: z.string().min(1).max(500).optional(),
  alt: z.string().min(1).max(500).optional(), title: z.string().min(1).max(500).optional(), testid: z.string().min(1).max(500).optional(),
}).strict();
const inspectCommand = z.object({
  ...keyed, kind: z.literal('inspect'), verb: z.enum(INSPECT_VERBS), target: inspectTarget,
  /** The attribute, for `attr`. */
  attr: z.string().min(1).max(200).optional(),
  /** CSS properties, for `styles`. */
  props: z.array(z.string().min(1).max(100)).max(50).optional(),
}).strict();

const emulateCommand = z.object({
  ...keyed, kind: z.literal('emulate'),
  device: (deviceSchema as unknown as SchemaOf<DeviceSpec>).optional(),
  settings: (emulationSchema as unknown as SchemaOf<EmulationSettings>).optional(),
  /** Loads the page again after a new device, whose user agent only then reaches it. Default: yes. */
  reload: z.boolean().optional(),
}).strict();

const closeCommand = z.object({ ...keyed, kind: z.literal('close') }).strict();

/** Asks a command that is running, or waiting, to stop. The session goes on, and the stopped command still has its own answer. Not queued behind it, of course. */
const stopCommand = z.object({ ...keyed, kind: z.literal('stop'), stops: idSchema }).strict();

export const sessionCommandSchema = z.discriminatedUnion('kind', [openCommand, executeCommand, observeCommand, inspectCommand, emulateCommand, closeCommand, stopCommand]);
export type SessionCommand = z.infer<typeof sessionCommandSchema>;
export type SessionCommandKind = SessionCommand['kind'];
export type SessionCommandOf<K extends SessionCommandKind> = Extract<SessionCommand, { kind: K }>;

// ---------------------------------------------------------------- answers

const extrasFields = {
  network: z.array(objectOf<Omit<NetworkEntry, 'requestBody' | 'responseBody'>>()({
    method: z.string(), url: z.string(), status: z.number().int().optional(), resourceType: z.string().optional(), at: z.number().optional(),
  })).optional(),
  console: z.array(z.object({ level: z.string(), text: z.string() }).strict()).optional(),
  storage: objectOf<StorageRead>()({
    local: z.record(z.string()), session: z.record(z.string()),
    cookies: z.array(objectOf<StorageRead['cookies'][number]>()({
      name: z.string(), domain: z.string().optional(), path: z.string().optional(), httpOnly: z.boolean().optional(), secure: z.boolean().optional(), value: z.literal('[redacted]'),
    })),
  }).optional(),
  snapshot: z.string().optional(),
  /** The measurement bundle's own report, whose shape is the bundle's. */
  checks: (z.record(z.unknown()) as unknown as SchemaOf<NonNullable<ScreenExtras['checks']>>).optional(),
  proposedChecks: (z.array(z.record(z.unknown())) as unknown as SchemaOf<ProposedCheck[]>).optional(),
  unavailable: z.array(z.object({ extra: z.string(), reason: z.string() }).strict()).optional(),
};

/** One screen as Claude sees it: bounded and redacted before it gets here. A picture travels beside it. `screen` is absent only when the page could not be read. */
export type SessionScreen = Omit<ScreenView, 'screenshotId' | 'look'>;
const screen = objectOf<SessionScreen>()({
  url: z.string(), route: z.string(), viewport: z.object({ width: z.number(), height: z.number() }).strict(), dialogs: z.array(landmark),
  elements: z.array(objectOf<SessionScreen['elements'][number]>()({
    identity: z.string(), role: z.string(), name: z.string().optional(), region: z.array(landmark).optional(), ordinal: z.number().int().optional(), value: z.string().optional(),
    options: z.array(z.object({ label: z.string(), selected: z.boolean() }).strict()).optional(), states: z.array(z.string()).optional(),
  })),
  text: z.array(z.string()), alerts: z.array(z.string()), counts: z.object({ elements: z.number().int(), textLines: z.number().int() }).strict().optional(),
  ...extrasFields,
});

export interface SessionPage { url: string; route: string; sig: string; elements: PageElement[] }
/** A step's outcome without the two page snapshots, which hold what is in the fields: the pages are sent as the screens library keeps them. */
export type SessionStepOutcome = Omit<StepOutcome, 'before' | 'after' | 'observation'> & { before: SessionPage; after: SessionPage; visits: Visit[]; observation?: ReportedObservation };
const changes = objectOf<ChangeSummary>()({
  none: z.boolean(), url: z.object({ from: z.string(), to: z.string() }).strict().optional(), newScreen: z.boolean(),
  dialogsOpened: z.array(z.string()), dialogsClosed: z.array(z.string()), added: z.array(z.string()), removed: z.array(z.string()),
  values: z.array(objectOf<ChangeSummary['values'][number]>()({ target: z.string(), before: z.string().optional(), after: z.string().optional() })),
  states: z.array(z.object({ target: z.string(), before: z.array(z.string()), after: z.array(z.string()) }).strict()),
  textAdded: z.array(z.string()), textRemoved: z.array(z.string()), writes: z.array(write),
  more: objectOf<NonNullable<ChangeSummary['more']>>()({ added: z.number().optional(), removed: z.number().optional(), values: z.number().optional(), textAdded: z.number().optional(), textRemoved: z.number().optional() }).optional(),
});
const outcome = objectOf<SessionStepOutcome>()({
  status: z.enum(['pass', 'fail', 'skipped']), reason: z.string().optional(), action: z.string(), event: engineEvent.optional(),
  target: objectOf<ResolvedTarget>()({ ...candidateFields, ref: z.string() }).optional(),
  before: page, after: page, /** The pages the step was on, the one it ended on last. */ visits: visitsSchema, changes, checks: z.array(checkOutcome), observation: observation.optional(), writes: z.array(write), diffs: z.array(diff), recordable: step,
  timing: objectOf<StepOutcome['timing']>()({ actMs: z.number(), waitMs: z.number(), totalMs: z.number(), readyMs: z.number().optional() }),
  /** What a script or a raw command answered, scrubbed and cut. Only a live session has it: somebody asked for it. */
  result: z.unknown(),
  warnings: z.array(z.string()).optional(), guardsSkipped: z.array(guardSkip).optional(), readOnly: z.boolean().optional(),
  suggestion: objectOf<NonNullable<StepOutcome['suggestion']>>()({ targetName: z.string(), locator: (targetLocatorSchema as unknown as SchemaOf<TargetLocator>).optional(), why: z.string() }).optional(),
  matched: z.array(matchedBranch).optional(), nativeDialogs: z.array(nativeDialog).optional(),
});

const picture = z.object({
  contentType: z.enum(['image/png', 'image/jpeg']), sha256: sha256Schema, bytes: z.number().int().min(1).max(SESSION_LIMITS.pictureBytes),
  /** The image itself, base64. */
  data: z.string(), image: sizeSchema.optional(),
  /** Where each element is, by identity, in CSS pixels of `viewport`. */
  boxes: z.record(box).optional(), viewport: sizeSchema.optional(), hidden: z.array(z.string()).optional(),
}).strict();
export type SessionPicture = z.infer<typeof picture>;

const seen = {
  screen: screen.optional(),
  /** Why the page could not be read. */
  screenError: z.string().optional(),
  story: objectOf<StoryProgress>()({ done: z.boolean(), unmet: z.array(z.string()) }).optional(),
  picture: picture.optional(),
  /** Visual faults that the page on the picture proves. Absent: it wasn't checked. */
  look: lookSchema.optional(),
  /** Why a picture that was asked for is missing. */
  pictureError: z.string().optional(),
  /** What the network refused since the last answer. */
  refused: z.array(refusedAddress).optional(),
};

/** `session_lost`: the browser is gone and nothing in it can be recovered. `session_ended`: it was closed, sat idle, or ran out of time. `own_session_expired`: `OWN_SESSION_EXPIRED`, of `open`. */
export const SESSION_ERROR_CODES = ['contract_version', 'invalid', 'not_found', 'lease_lost', 'not_open', 'busy', 'session_lost', 'session_ended', 'env_refused', 'env_not_public', 'writes_not_allowed', 'open_failed', 'own_session_expired', 'save_point_unreachable', 'invalid_step', 'unsupported_action', 'sensitive_field', 'browser_error'] as const;
export type SessionErrorCode = (typeof SESSION_ERROR_CODES)[number];

/** How a closed session's browser ended. `not_killed`: something of it may still be running. */
export const BROWSER_ENDS = ['closed', 'killed', 'gone', 'not_killed'] as const;
export type BrowserEnding = (typeof BROWSER_ENDS)[number];

const answered = { contract: z.literal(CONTRACT_VERSION), jobId: idSchema, commandId: idSchema, at: timeSchema };
const ok = { ...answered, ok: z.literal(true) };
const doneSchema = z.discriminatedUnion('kind', [
  z.object({ ...ok, kind: z.literal('open'), /** The page it opened on. Absent when it could not be read. */ visits: visitsSchema.optional(), ...seen }).strict(),
  z.object({
    ...ok, kind: z.literal('execute'), outcomes: z.array(outcome),
    /** The step it stopped at, when it did not run them all, and why when the browser could not go on. */
    stoppedAt: countSchema.optional(), error: z.string().optional(), ...seen,
  }).strict(),
  z.object({ ...ok, kind: z.literal('observe'), ...seen }).strict(),
  z.object({ ...ok, kind: z.literal('inspect'), verb: z.enum(INSPECT_VERBS), value: z.unknown(), truncated: z.boolean() }).strict(),
  z.object({ ...ok, kind: z.literal('emulate'), applied: z.array(z.string()), notApplied: z.array(z.object({ setting: z.string(), reason: z.string() }).strict()),
    /** The new device's, as the browser gave it. */
    viewport: sizeSchema.optional(), ...seen }).strict(),
  z.object({ ...ok, kind: z.literal('close'), browser: z.enum(BROWSER_ENDS).optional() }).strict(),
  z.object({ ...ok, kind: z.literal('stop'), /** False: that command was not running or waiting any more. */ stopped: z.boolean() }).strict(),
]);
const failedSchema = z.object({ ...answered, ok: z.literal(false), code: z.enum(SESSION_ERROR_CODES), message: z.string() }).strict();

export const sessionAnswerSchema = z.union([failedSchema, doneSchema]);
export type SessionAnswer = z.infer<typeof sessionAnswerSchema>;
export type SessionFailure = z.infer<typeof failedSchema>;
export type SessionDone<K extends SessionCommandKind = SessionCommandKind> = Extract<z.infer<typeof doneSchema>, { kind: K }>;
