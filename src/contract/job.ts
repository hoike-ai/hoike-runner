import { z } from 'zod';
import { JOURNEY_MAX_STEPS } from '../control/limits.js';
import { deviceSchema, dialogAnswerSchema, guardSettingsSchema, journeyStepSchema, secretNamesOf, storySchema } from '../control/step-schema.js';
import type { DeviceSpec, DialogAnswer, GuardSettings, JourneyStep, Story } from '../control/types.js';
import { MAP_LIMITS, PatternError, parsePattern, patternText } from '../map/pattern.js';
import { compareSettingsSchema } from './compare.js';
import { MAX_FRAME_BYTES, MAX_RECORDING_BYTES, hostSchema, httpUrlSchema, idSchema, originOf, originSchema, refuseWith, type SchemaOf } from './parts.js';
import { jobWriteModeSchema, requestRulesSchema } from './safety.js';
import { acceptedSitesSchema, secretsNamed, signInSchema, sitesTypedOn, type SignIn } from './sign-in.js';
import { CONTRACT_VERSION } from './version.js';

// The job: everything a runner needs for one piece of work, so that it never asks Hoʻike a question while it works. It holds no secret
// value, no storage key and no address of Hoʻike's own.

export const JOB_KINDS = ['journey', 'sweep', 'crawl', 'sign_in_check', 'session', 'reach', 'own_sign_in'] as const;
export type JobKind = (typeof JOB_KINDS)[number];

const roleSchema = z.string().min(1).max(100);
/** A secret's name, as `{{secret.<name>}}` holds it (`SECRET_REF`). */
export const SECRET_NAME_IN_JOB =/^[a-z][a-z0-9_]{0,59}$/;
/** The most secret names one job may list. */
export const MAX_JOB_SECRETS = 200;

/** The secret names a job with this sign-in and these steps types, once each and sorted: what it lists as `secrets`. */
export function secretsTypedBy(signIn: SignIn, steps: readonly { event: { kind: string; payload?: unknown } }[] = []): string[] {
  return [...new Set([...secretsNamed(signIn), ...secretNamesOf(steps)])].sort();
}

/** The secrets a job may type. A job without the list may type none. */
export const jobSecrets = (job: Pick<Job, 'secrets'>): readonly string[] => job.secrets ?? [];

/** The stages of making a test account by journeys, in order. `give_role` is left out when the sign-up already gives the role, or a person does. */
export const MAKING_STAGES = ['sign_up', 'give_role', 'check'] as const;
export type MakingStage = (typeof MAKING_STAGES)[number];

/**
 * This job is one stage of making a test account, and `making` is the same in all of them but for the stage. Before `sign_up` the runner makes the password and keeps it and the address as
 * pending, for this account alone; every stage's steps and sign-in get those under the two names, never what the role signs in with now; and once `check` passed they take its place, before
 * `finished` is sent. A stage that is run again uses the values it finds, so an id is never used for a second account.
 */
const makingSchema = z.object({
  id: idSchema,
  stage: z.enum(MAKING_STAGES),
  /** The role the account is for. In `give_role` the job signs in as another one. */
  role: roleSchema,
  /** The name the role's sign-in types the address by, and the address, which Hoʻike chose. */
  email: z.object({ secret: z.string().regex(SECRET_NAME_IN_JOB), address: z.string().max(254).email() }).strict(),
  /** The name the role's sign-in types the password by. The password itself never leaves the runner. */
  password: z.object({ secret: z.string().regex(SECRET_NAME_IN_JOB) }).strict(),
}).strict();
export type Making = z.infer<typeof makingSchema>;

/** Headers an admin may have a runner add: the ones hosting services made for this, never one the app or the browser sets itself (`authorization`, `cookie`, `host`). */
export const ACCESS_HEADER = /^(x|cf)-[a-z0-9]+(-[a-z0-9]+)*$/;

/** How a journey gets past a protected preview's sign-in page: the value of a secret of the customer's runner, sent as a header to that one origin. It holds the secret's name only. */
const previewAccessSchema = z.object({
  origin: originSchema,
  header: z.string().max(100).regex(ACCESS_HEADER, 'must be a header such as x-vercel-protection-bypass'),
  secret: z.string().regex(SECRET_NAME_IN_JOB),
}).strict();
export type PreviewAccess = z.infer<typeof previewAccessSchema>;

/** Nothing on the way may read the value: https, or this computer itself. */
const isPrivateWay = (origin: string): boolean => { const u = new URL(origin); return u.protocol === 'https:' || ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname); };

const targetSchema = z.object({
  product: z.object({ id: idSchema }).strict(),
  /** Its real name, for the words of a result. */
  environment: z.object({ id: idSchema, name: z.string().min(1).max(200) }).strict(),
  /** Where the browser starts, and what a path such as `/pricing` is relative to. */
  baseUrl: httpUrlSchema,
  /** Every app of the environment, by its key. */
  baseUrls: z.record(httpUrlSchema),
  allowedOrigins: z.array(originSchema).min(1).max(50),
  /**
   * Hosts this job's browser never opens. Hoʻike sends none: its own fence has refused other customers' addresses before a job exists, and a job must never carry them (it may
   * go to a third party's machine).
   */
  refusedHosts: z.array(hostSchema).max(1000),
  /** First segments of the environment's paths whose next segment is a secret: whatever the runner says of an address leaves that out. Absent: none. */
  secretPathSegments: z.array(z.string().min(1).max(100).regex(/^[^/?#\s]+$/)).min(1).max(50).optional(),
  /** A journey, or a compare capture's sweep, on a protected preview, on a customer's own runner. Absent: nothing is added to any request. */
  previewAccess: previewAccessSchema.optional(),
  /** The sites a customer's runner may type this job's values on though nobody confirmed them there. Absent: none. */
  accepted: acceptedSitesSchema.optional(),
}).strict();
export type JobTarget = z.infer<typeof targetSchema>;

/** An entry of the map: the pattern of the addresses that show one screen (`map/pattern.ts`). One the matcher does not read is refused with the reason. */
const mapEntrySchema = z.object({
  screenId: idSchema,
  app: z.string().min(1).max(MAP_LIMITS.app),
  // The other limits are `parsePattern`'s.
  path: z.string().min(1),
  hash: z.string().min(1).optional(),
  query: z.record(z.string().nullable()).optional(),
}).strict().superRefine((e, ctx) => {
  try {
    parsePattern(e);
  } catch (err) {
    if (!(err instanceof PatternError)) throw err;
    refuseWith(ctx, 'invalid', `the pattern ${patternText(e).slice(0, 200)} is not accepted: ${err.message}`);
  }
});

/**
 * The product's map as it was when the job was made, so that a runner knows which screen a page is (`place`). What Hoʻike places is the record. That no two entries tie is
 * Hoʻike's to check, once, when the revision is written (`checkMap`).
 */
const mapSchema = z.object({ revisionId: idSchema, entries: z.array(mapEntrySchema).max(MAP_LIMITS.entries) }).strict();

/** The checks of one screen. The standard checks (the page has an address, it shows no error) always run and are not listed. */
const screenChecksSchema = z.object({
  /** The screen the job's map places the page on, or that the step names. */
  screenId: idSchema,
  /** The screen's name, for the words of a result. */
  name: z.string().max(300).optional(),
  navHasNames: z.array(z.string()).max(200).optional(),
  formHasControls: z.array(z.string()).max(200).optional(),
}).strict();
export type ScreenChecks = z.infer<typeof screenChecksSchema>;

/** The screen a step should land on. A step that is not listed may land anywhere. */
const expectedScreenSchema = z.object({
  /** 0-based, in the job's steps. */
  step: z.number().int().min(0),
  screenId: idSchema,
  /** No address shows it: the step's own checks say whether it is there, and the map is not asked. */
  adHoc: z.literal(true).optional(),
}).strict();

const journeyWorkSchema = z.object({
  journeyId: idSchema,
  /** The pinned version. Absent only for a journey that has none. */
  versionId: idSchema.optional(),
  name: z.string().min(1).max(500),
  role: roleSchema,
  steps: z.array(journeyStepSchema as unknown as SchemaOf<JourneyStep>).max(JOURNEY_MAX_STEPS),
  story: (storySchema as unknown as SchemaOf<Story>).optional(),
  guards: (guardSettingsSchema as unknown as SchemaOf<GuardSettings>).optional(),
  dialogPolicy: (dialogAnswerSchema as unknown as SchemaOf<DialogAnswer>).optional(),
  /** Which steps to record, 0-based. Earlier ones are replayed without a record. `only` is one step; otherwise `from` and `to`, each optional. */
  window: z.union([z.object({ only: z.number().int().min(0) }).strict(), z.object({ from: z.number().int().min(0).optional(), to: z.number().int().min(0).optional() }).strict()]),
  /** What the `{{gen.*}}` tokens of the steps stand for. Never a secret. */
  templates: z.object({ tag: z.string().min(1).max(40) }).strict(),
  checks: z.array(screenChecksSchema).max(2000),
  /** Which screens its steps should land on, at most one each. A runner stops at a step that landed on another, before the next one can change anything there. */
  expects: z.array(expectedScreenSchema).max(2000).optional(),
}).strict();
export type JourneyWork = z.infer<typeof journeyWorkSchema>;

const crawlWorkSchema = z.object({
  role: roleSchema,
  startUrls: z.array(httpUrlSchema).min(1).max(100),
  maxStates: z.number().int().min(1).max(5000).optional(),
  maxDepth: z.number().int().min(0).max(100).optional(),
  /** Stop as soon as `maxStates` is reached. */
  stopWhenFull: z.boolean(),
  checks: z.array(screenChecksSchema).max(2000),
}).strict();

/** What a review capture measures against: numbers from the rubric and the product, never the rubric itself. */
const reviewSettingsSchema = z.object({
  thresholds: z.record(z.number()).optional(),
  tokens: z.object({ colors: z.array(z.string().max(100)).max(200), fonts: z.array(z.string().max(200)).max(200) }).strict().optional(),
  primarySelector: z.string().max(300).optional(),
}).strict();
export type ReviewSettings = z.infer<typeof reviewSettingsSchema>;

/** How a journey run is filmed. Absent from a job: it is not, nor can anybody watch it live. */
const recordingSettingsSchema = z.object({
  /** Pictures a second, at most. */
  fps: z.number().int().min(1).max(10),
  /** The recording ends where its archive would be larger. */
  maxBytes: z.number().int().min(1).max(MAX_RECORDING_BYTES),
  /** A live frame that is larger is not sent. */
  frameBytes: z.number().int().min(1).max(MAX_FRAME_BYTES),
}).strict();
export type RecordingSettings = z.infer<typeof recordingSettingsSchema>;

const common = {
  contract: z.literal(CONTRACT_VERSION),
  jobId: idSchema,
  /** Who holds the job now. A result that names an older lease is refused. */
  leaseId: idSchema,
  target: targetSchema,
  /** Absent: the product has no map yet. */
  map: mapSchema.optional(),
  signIn: signInSchema,
  /**
   * The names of the only secrets this job may type, never a value: the ones its sign-in and its steps name. A step that names any other is told the secret does not exist,
   * whether this runner holds it or not. Absent: none.
   */
  secrets: z.array(z.string().regex(SECRET_NAME_IN_JOB)).max(MAX_JOB_SECRETS).optional(),
  /** Absent: the job makes no test account. */
  making: makingSchema.optional(),
  safety: z.object({
    writes: jobWriteModeSchema, rules: requestRulesSchema,
    /**
     * The hosts whose control the customer proved to Hoʻike. Sent only to Hoʻike's own runner, with a journey that changes data or with
     * `rules.readCalls`: it changes nothing, and lets no such call through, on any other host.
     */
    verifiedHosts: z.array(hostSchema).max(100).optional(),
  }).strict(),
  browser: z.object({ device: deviceSchema as unknown as SchemaOf<DeviceSpec>, userAgent: z.string().min(1).max(500).optional() }).strict(),
  /** For a job whose capture is `review`. */
  review: reviewSettingsSchema.optional(),
  /** For a job whose capture is `compare`. Absent: the limits of `COMPARE_LIMITS`, and the page is held still. */
  compare: compareSettingsSchema.optional(),
  /** The job ends by itself after this long. */
  maxSeconds: z.number().int().min(1).max(24 * 3600),
};

export const jobSchema = z.discriminatedUnion('kind', [
  /** With `compare` it judges nothing: it walks the steps, and each page they reach is held still and measured. */
  z.object({ ...common, kind: z.literal('journey'), capture: z.enum(['light', 'full', 'review', 'compare']), work: journeyWorkSchema, recording: recordingSettingsSchema.optional() }).strict(),
  /** Addresses visited one after another for their pictures: a journey that judges nothing. */
  z.object({ ...common, kind: z.literal('sweep'), capture: z.literal('compare'), work: journeyWorkSchema }).strict(),
  z.object({ ...common, kind: z.literal('crawl'), capture: z.enum(['light', 'full', 'review']), work: crawlWorkSchema }).strict(),
  /** Signs in and ends. */
  z.object({
    ...common, kind: z.literal('sign_in_check'), capture: z.enum(['light', 'full']),
    /** `startPath` is where the check lands: the role's first discovery start path. */
    work: z.object({ role: roleSchema, startPath: z.string().min(1).max(500).startsWith('/').optional() }).strict(),
  }).strict(),
  /** A live session: what it does arrives as commands, not in the job. */
  z.object({
    ...common, kind: z.literal('session'), capture: z.enum(['light', 'full', 'review']),
    work: z.object({ role: roleSchema, guards: (guardSettingsSchema as unknown as SchemaOf<GuardSettings>).optional(), dialogPolicy: (dialogAnswerSchema as unknown as SchemaOf<DialogAnswer>).optional(), idleSeconds: z.number().int().min(1).max(24 * 3600) }).strict(),
  }).strict(),
  /** Opens `target.baseUrl` as a visitor and says whether it got there (`finished.reach`). */
  z.object({ ...common, kind: z.literal('reach'), capture: z.literal('light'), work: z.object({ role: roleSchema }).strict() }).strict(),
  /** Opens an ordinary browser window on the runner's computer, where a person signs in as the role themselves, and keeps the session there (`finished.ownSignIn`). */
  z.object({
    ...common, kind: z.literal('own_sign_in'), capture: z.literal('light'),
    /** `roleName`: what the window calls the role. `startPath`: the page that must look different once signed in, a whole address when it is on another of the environment's apps. */
    work: z.object({ role: roleSchema, roleName: z.string().min(1).max(200), startPath: z.string().min(1).max(500) }).strict(),
  }).strict(),
]).superRefine((job, ctx) => {
  const { target, safety, signIn } = job;
  const bad = (message: string, path: Array<string | number>): void => refuseWith(ctx, 'invalid', message, path);
  const inside = (url: string, path: Array<string | number>): void => {
    if (!target.allowedOrigins.includes(originOf(url) ?? '')) bad(`${url.slice(0, 200)} is outside the job's allowed origins`, path);
  };

  inside(target.baseUrl, ['target', 'baseUrl']);
  for (const [app, url] of Object.entries(target.baseUrls)) inside(url, ['target', 'baseUrls', app]);
  // An origin the browser may visit and no rule judges would be one where a write passes unseen.
  for (const [i, origin] of target.allowedOrigins.entries()) {
    if (!safety.rules.origins.includes(origin) && !safety.rules.identityOrigins.includes(origin)) bad(`no write rule covers ${origin}`, ['target', 'allowedOrigins', i]);
  }

  const access = target.previewAccess;
  if (access !== undefined) {
    const at = ['target', 'previewAccess'];
    if (job.capture !== 'compare' && (job.kind !== 'journey' || job.capture === 'review')) bad('only a journey or a compare capture opens a protected preview, and it is not reviewed there', at);
    if (!target.allowedOrigins.includes(access.origin)) bad(`${access.origin} is outside the job's allowed origins`, [...at, 'origin']);
    else if (!isPrivateWay(access.origin)) bad('a secret is sent only over https', [...at, 'origin']);
  }

  if (job.work.role !== signIn.role) bad(`the work is for the role ${job.work.role}, and the job signs in as ${signIn.role}`, ['signIn', 'role']);
  if (job.kind === 'sign_in_check' && signIn.how === 'visitor') bad('a sign-in check needs a way to sign in', ['signIn']);
  if (job.kind === 'reach' && signIn.how !== 'visitor') bad('a reach check signs in as nobody', ['signIn']);
  if (job.kind === 'own_sign_in') {
    if (signIn.how !== 'own_session') bad('a person signs in here themselves, so the job has no other sign-in', ['signIn']);
    inside(URL.canParse(job.work.startPath, target.baseUrl) ? new URL(job.work.startPath, target.baseUrl).href : job.work.startPath, ['work', 'startPath']);
  }
  if (job.kind === 'crawl') job.work.startUrls.forEach((u, i) => inside(u, ['work', 'startUrls', i]));
  if (job.kind !== 'journey' && safety.writes === 'open') refuseWith(ctx, 'writes_not_allowed', `only a journey may change data on the site, and this job is a ${job.kind.replace(/_/g, ' ')}`, ['safety', 'writes']);
  else if ((job.kind === 'crawl' || job.kind === 'sweep' || job.kind === 'reach' || job.kind === 'own_sign_in') && safety.writes !== 'none') refuseWith(ctx, 'writes_not_allowed', `a ${job.kind.replace(/_/g, ' ')} only looks: its write mode is none`, ['safety', 'writes']);
  else if (job.capture === 'compare' && safety.writes !== 'none') refuseWith(ctx, 'writes_not_allowed', 'a compare capture only looks: its write mode is none', ['safety', 'writes']);
  if (job.compare !== undefined && job.capture !== 'compare') bad('only a compare capture has compare settings', ['compare']);

  if (job.kind === 'journey' || job.kind === 'sweep') {
    const { steps, window, expects = [] } = job.work;
    const within = (n: number | undefined, path: Array<string | number>): void => {
      if (n !== undefined && n >= steps.length) bad(`step ${String(n)} is outside the journey's ${String(steps.length)} steps`, path);
    };
    if ('only' in window) within(window.only, ['work', 'window', 'only']);
    else {
      within(window.from, ['work', 'window', 'from']);
      within(window.to, ['work', 'window', 'to']);
      if (window.from !== undefined && window.to !== undefined && window.to < window.from) bad('the window ends before it starts', ['work', 'window']);
    }
    expects.forEach((e, i) => within(e.step, ['work', 'expects', i, 'step']));
    if (new Set(expects.map((e) => e.step)).size !== expects.length) bad('a step expects two screens', ['work', 'expects']);
    // Without the map every page would do, and with one that lacks the screen none would.
    const mapped = job.map && new Set(job.map.entries.map((e) => e.screenId));
    if (mapped === undefined && expects.some((e) => e.adHoc !== true)) bad('a step expects a screen by its address, and the job has no map', ['work', 'expects']);
    expects.forEach((e, i) => { if (mapped !== undefined && e.adHoc !== true && !mapped.has(e.screenId)) bad(`a step expects the screen ${e.screenId}, which is not in the job's map`, ['work', 'expects', i, 'screenId']); });
  }
  if (job.making !== undefined) {
    const { stage, role, email, password } = job.making;
    const at = (...path: string[]): string[] => ['making', ...path];
    const both = [email.secret, password.secret];
    if (email.secret === password.secret) bad('the address and the password have one name', at('password', 'secret'));
    if (job.kind !== (stage === 'check' ? 'sign_in_check' : 'journey')) bad(`the stage ${stage} is not a ${job.kind.replace(/_/g, ' ')}`, at('stage'));
    if (stage === 'sign_up') {
      if (signIn.how !== 'visitor') bad('nobody is signed in when an account is made', ['signIn']);
      const left = both.filter((n) => job.kind === 'journey' && !secretNamesOf(job.work.steps).includes(n));
      if (left.length > 0) bad(`the sign-up never types ${left.join(' or ')}, so nobody could sign in with it`, ['work', 'steps']);
    } else if (stage === 'give_role') {
      if (signIn.role === role) bad('the account can\'t give itself its role', ['signIn', 'role']);
    } else {
      if (signIn.role !== role) bad(`the check signs in as ${signIn.role}, and the account is for ${role}`, ['signIn', 'role']);
      const typed = secretsNamed(signIn);
      if (typed.length !== 2 || !both.every((n) => typed.includes(n))) bad('the check signs in with the account\'s address and password, and nothing else', ['signIn', 'steps']);
    }
    // Hoʻike accepts sites on Local and Test environments only, never on a Production one. So no account is made there, whoever asks.
    const sites = [originOf(target.baseUrl)!, ...(stage === 'check' ? sitesTypedOn(signIn, target.baseUrl) : [])];
    const not = [...new Set(sites)].filter((s) => target.accepted?.sites.includes(s) !== true);
    if (not.length > 0) bad(`a test account is made only on the accepted sites of a Local or Test environment, and ${not.join(', ')} ${not.length === 1 ? 'is' : 'are'} not`, ['target', 'accepted']);
  }

  // Whatever the job itself types must be listed: a list that leaves one out would fail the job later, at the keystroke.
  const listed = job.secrets ?? [];
  const left = secretsTypedBy(signIn, job.kind === 'journey' || job.kind === 'sweep' ? job.work.steps : []).filter((n) => !listed.includes(n));
  if (left.length > 0) bad(`the job types ${left.join(', ')}, and its list of secrets leaves ${left.length === 1 ? 'it' : 'them'} out`, ['secrets']);
});

/** A job as it was checked. */
export type Job = z.infer<typeof jobSchema>;
export type JobOf<K extends JobKind> = Extract<Job, { kind: K }>;
