import { z } from 'zod';
import { SECRET_REF } from '../control/step-schema.js';
import { JOB_KINDS, jobSchema } from './job.js';
import { MAX_FRAME_BYTES, MAX_RECORDING_BYTES, idSchema, originSchema, sha256Schema, timeSchema } from './parts.js';
import { jobEventSchema } from './result.js';
import { MIN_SECRET_LENGTH } from './safety.js';
import { sessionAnswerSchema, sessionCommandSchema } from './session.js';
import { MAX_OWN_SITES, MAX_SIGN_IN_SITES, acceptedSitesSchema, secretRef } from './sign-in.js';
import { CONTRACT_VERSION } from './version.js';

// The messages under `/runner/v1`. Shapes only. The key is in the `Authorization` header,
// and nothing in a body says what kind of runner this is, whose it is, or what it may reach.

export const RUNNER_LIMITS = {
  /** A claim is held open this long when there is no work. */
  claimWaitMs: 25_000,
  eventsPerBatch: 50,
  batchBytes: 8 * 1024 * 1024,
  jobBytes: 8 * 1024 * 1024,
  uploadsPerRequest: 50,
  pictureBytes: 25 * 1024 * 1024,
  /** One command to a live session, and one answer. */
  commandBytes: 1024 * 1024,
  answerBytes: 8 * 1024 * 1024,
  /** A runner's wait for the next command to its live session is held open this long. */
  commandWaitMs: 25_000,
  commandsPerAnswer: 20,
  /** A runner's question for a mail's code or link is held open this long, and asked again until this much has passed in all. */
  inboxWaitMs: 25_000,
  inboxTotalMs: 120_000,
  /** The archive of a run's recording. */
  recordingBytes: MAX_RECORDING_BYTES,
  /** One live frame. */
  frameBytes: MAX_FRAME_BYTES,
  /** A runner's question whether somebody watches its job is held open this long. */
  liveWaitMs: 25_000,
} as const;

const contract = z.literal(CONTRACT_VERSION);
const lease = { jobId: idSchema, leaseId: idSchema };

/** The most a runner says of why it takes no work or isn't updated. */
export const MAX_REASON = 500;

/** The commit of Hoʻike's source a runner release was exported from: 40 lower-case hex characters. */
export const RUNNER_SOURCE_PATTERN = /^[0-9a-f]{40}$/;

/**
 * What a runner says about itself. `source` is the source commit stamped into its release, absent when it has none (run from source, or older than the stamp); `autoUpdate` whether it
 * installs a new release by itself. Both are optional and additive: a runner that sends `source` reads `update` in the answers, and one that does not is never sent it.
 */
export const runnerInfoSchema = z.object({
  version: z.string().min(1).max(100), platform: z.string().max(100).optional(),
  source: z.string().regex(RUNNER_SOURCE_PATTERN).optional(), autoUpdate: z.boolean().optional(),
  /**
   * Optional and additive, like `source`. `release`: the release number stamped into it (UTC yyyymmddhhmmss), so that a Hoʻike pinned to an older release counts it as current
   * rather than offering it a step back. `updateWait`: why the update it was offered isn't installed yet, while it waits: `limited` (GitHub is limiting it), `busy` (another
   * update of its computer's runner is under way) or `job` (it updates between jobs, and one is running). `updateProblem`: why its last try didn't install the update, or why it
   * can't try, in words for a person; it goes on trying. A Hoʻike from before them refuses a request that has them; the runner then asks again without.
   */
  release: z.number().int().min(0).max(99_999_999_999_999).optional(),
  updateWait: z.enum(['limited', 'busy', 'job']).optional(),
  updateProblem: z.string().min(1).max(MAX_REASON).optional(),
}).strict();
export type RunnerInfo = z.infer<typeof runnerInfoSchema>;

/**
 * Hoʻike's current runner release (its pin), offered when it differs from the runner's `source`: the public package to install, and the source commit and the release number it must
 * carry. The runner checks all three itself before it installs anything (`update/release.ts`): an offer says which release, never that it is a real one.
 * `release` is sent only to a runner that reports its own `release` (one that reads it), and such a runner installs no offer without it.
 */
export const runnerUpdateSchema = z.object({
  package: z.string().min(1).max(300), source: z.string().regex(RUNNER_SOURCE_PATTERN), release: z.number().int().min(0).max(99_999_999_999_999).optional(),
}).strict();
export type RunnerUpdate = z.infer<typeof runnerUpdateSchema>;

/** `contract` is any number here, so that an old runner is told how to update instead of that its message is malformed (`checkRunnerVersion`). */
export const claimRequestSchema = z.object({
  contract: z.number().int().min(0),
  runner: runnerInfoSchema,
  /** The kinds it can do, and how many more jobs it has room for. */
  kinds: z.array(z.enum(JOB_KINDS)).min(1),
  free: z.number().int().min(1).max(100),
  waitMs: z.number().int().min(0).max(RUNNER_LIMITS.claimWaitMs),
}).strict();
export type ClaimRequest = z.infer<typeof claimRequestSchema>;

/** The longest value of a hosted test sign-in. */
export const MAX_SECRET_LENGTH = 1000;
/** One value, and the only sites it may be typed on: the ones an Admin confirmed for it. */
const leasedSecretSchema = z.object({ value: z.string().min(MIN_SECRET_LENGTH).max(MAX_SECRET_LENGTH), origins: z.array(originSchema).min(1).max(MAX_SIGN_IN_SITES) }).strict();
export type LeasedSecret = z.infer<typeof leasedSecretSchema>;
const leasedSecretsSchema = z.record(z.string().refine((n) => SECRET_REF.test(secretRef(n)), { message: 'not a secret name' }), leasedSecretSchema);

/** Every answer may carry `update`, and only to a runner that sent its `source`: one without is no release, so there is none to tell it of. */
const update = runnerUpdateSchema.optional();
export const claimResponseSchema = z.discriminatedUnion('status', [
  z.object({ status: z.literal('none'), update }).strict(),
  z.object({
    status: z.literal('job'),
    job: jobSchema,
    /** Send a heartbeat this often. The lease ends at `leaseExpiresAt` unless one arrives. */
    heartbeatSeconds: z.number().int().min(1).max(300),
    leaseExpiresAt: timeSchema,
    /**
     * The values the job's sign-in names, for Hoʻike's own runner only, and only in the answer that gives it the lease. They are beside the job and never in it, because a
     * job is checked, logged by id and kept; nothing keeps these. Each comes with the sites it is confirmed for, and the runner types it nowhere else.
     */
    secrets: leasedSecretsSchema.optional(),
    update,
  }).strict(),
  z.object({ status: z.literal('refused'), code: z.enum(['runner_too_old', 'runner_too_new', 'key_revoked']), message: z.string(), update }).strict(),
]);
export type ClaimResponse = z.infer<typeof claimResponseSchema>;

/** `hoike-runner update` asks which release is current, without asking for work. `update` is absent when the runner's `source` is the current one. */
export const releaseRequestSchema = z.object({ contract: z.number().int().min(0), runner: runnerInfoSchema }).strict();
export const releaseResponseSchema = z.object({ update }).strict();
export type ReleaseRequest = z.infer<typeof releaseRequestSchema>;
export type ReleaseResponse = z.infer<typeof releaseResponseSchema>;

/** `active`: go on. `cancel`: stop, and send `finished`. `lost`: the lease is gone, so close the browser and send nothing more. */
export const LEASE_STATES = ['active', 'cancel', 'lost'] as const;
const leaseState = z.enum(LEASE_STATES);

export const heartbeatRequestSchema = z.object({ contract, jobs: z.array(z.object(lease).strict()).min(1).max(100) }).strict();
export const heartbeatResponseSchema = z.object({ jobs: z.array(z.object({ ...lease, state: leaseState, leaseExpiresAt: timeSchema.optional() }).strict()) }).strict();
export type HeartbeatRequest = z.infer<typeof heartbeatRequestSchema>;
export type HeartbeatResponse = z.infer<typeof heartbeatResponseSchema>;

export const eventsRequestSchema = z.object({ contract, ...lease, events: z.array(jobEventSchema).min(1).max(RUNNER_LIMITS.eventsPerBatch) }).strict()
  .superRefine((b, ctx) => b.events.forEach((e, i) => {
    if (e.jobId !== b.jobId) ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'an event of another job', path: ['events', i, 'jobId'] });
  }));
/** `repeated` events were already there and changed nothing. */
export const eventsResponseSchema = z.object({ accepted: z.number().int().min(0), repeated: z.number().int().min(0), state: leaseState }).strict();
export type EventsRequest = z.infer<typeof eventsRequestSchema>;
export type EventsResponse = z.infer<typeof eventsResponseSchema>;

/**
 * A live session's traffic, both ways in one request. The runner keeps one open (`waitMs`) to be told of commands, and sends each answer in one of its own (`waitMs: 0`).
 * `have`: the commands it has already been given and not answered yet. One that is unanswered and not listed there is sent again, so a lost response loses nothing.
 */
export const sessionRequestSchema = z.object({
  contract, ...lease, have: z.array(idSchema).max(100), answers: z.array(sessionAnswerSchema).max(RUNNER_LIMITS.commandsPerAnswer),
  waitMs: z.number().int().min(0).max(RUNNER_LIMITS.commandWaitMs),
}).strict().superRefine((b, ctx) => b.answers.forEach((a, i) => {
  if (a.jobId !== b.jobId) ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'an answer of another session', path: ['answers', i, 'jobId'] });
}));
export const sessionResponseSchema = z.object({ state: leaseState, commands: z.array(sessionCommandSchema).max(RUNNER_LIMITS.commandsPerAnswer) }).strict();
export type SessionRequest = z.infer<typeof sessionRequestSchema>;
export type SessionResponse = z.infer<typeof sessionResponseSchema>;

/**
 * A runner asks this before it keeps the session a person made (`own_sign_in`), with the job's lease: Hoʻike notes it, or says why it can't be used (`refused`). Until `keep` the runner
 * writes nothing, so a refusal leaves nothing behind, and the session of before as it was. `followed` and `sites` are as in the job's result.
 */
export const ownSignInRequestSchema = z.object({ contract, ...lease, followed: z.array(originSchema).max(MAX_OWN_SITES), sites: z.array(originSchema).max(MAX_OWN_SITES) }).strict();
export const ownSignInResponseSchema = z.discriminatedUnion('state', [
  z.object({ state: z.literal('keep') }).strict(),
  z.object({ state: z.literal('refused'), reason: z.string().min(1).max(2000) }).strict(),
  z.object({ state: z.literal('lost') }).strict(),
]);
export type OwnSignInRequest = z.infer<typeof ownSignInRequestSchema>;
export type OwnSignInResponse = z.infer<typeof ownSignInResponseSchema>;

/**
 * A step needs the code or a link of a mail sent to the job's own test account. The runner sends its lease and no address: Hoʻike finds the inbox through the job, checks that this runner's
 * key holds that lease now, and reads only mail newer than the job. `ask` is new for each step that asks and stays the same while that step asks again, so an answer that was lost on
 * the way is given once more; a mail that answered one `ask` never answers another.
 */
export const inboxRequestSchema = z.object({
  contract, ...lease, ask: idSchema,
  want: z.enum(['code', 'link']),
  /** With `link`: the start of the path of the one that is meant. */
  path: z.string().min(1).max(200).startsWith('/').optional(),
  waitMs: z.number().int().min(0).max(RUNNER_LIMITS.inboxWaitMs),
}).strict().refine((r) => r.want === 'link' || r.path === undefined, { message: 'only a link has a path', path: ['path'] });
export const inboxResponseSchema = z.discriminatedUnion('state', [
  /** The value is the code, or the link's whole address. The runner treats it as a secret, and decides itself whether it opens a link. */
  z.object({ state: z.literal('found'), value: z.string().min(MIN_SECRET_LENGTH).max(4000).regex(/^\S+$/) }).strict(),
  /** No such mail yet: ask again. */
  z.object({ state: z.literal('waiting') }).strict(),
  /** Asking again would not help: the mail has no code, or several; or the job has no inbox. `reason` is for a person, and quotes nothing of the mail. */
  z.object({ state: z.literal('refused'), reason: z.string().min(1).max(MAX_REASON) }).strict(),
  z.object({ state: z.literal('lost') }).strict(),
]);
export type InboxRequest = z.infer<typeof inboxRequestSchema>;
export type InboxResponse = z.infer<typeof inboxResponseSchema>;

/**
 * The secrets a customer's runner needs for the roles it may sign in as: names only, each with the role and product that need it, so the runner can say at start which ones it
 * lacks. Hoʻike never learns which ones it has. A hosted key is told none: its values come with each lease.
 */
export const signInNamesRequestSchema = z.object({ contract }).strict();
export const signInNeedSchema = z.object({
  product: z.string().min(1).max(200), role: z.string().min(1).max(100), roleName: z.string().max(200),
  names: z.array(z.string().refine((n) => SECRET_REF.test(secretRef(n)), 'a secret name')).max(50),
  /** The environment the values are for: its test account may have others than the next one's. Absent: any environment. Values for a Production one are never read from a file. */
  environment: z.object({ id: idSchema, name: z.string().min(1).max(200), production: z.boolean() }).strict().optional(),
  /** The product's Admins approve what agents change: a person at the terminal says yes before values are read from a file. */
  agentChangesWait: z.literal(true).optional(),
  /**
   * What a person is shown, and confirms, before a value is typed there. The environment's addresses: `main`, where one of its apps is, or another one it lists, with who added that
   * and when, where Hoʻike knows. And the sites the role's saved sign-in steps go to besides its apps', which may be some of the same.
   */
  addresses: z.array(z.object({ site: originSchema, main: z.boolean(), added: z.object({ by: z.enum(['agent', 'person']), at: timeSchema }).strict().optional() }).strict()).max(MAX_SIGN_IN_SITES),
  sites: z.array(originSchema).max(MAX_SIGN_IN_SITES),
  /** Those of both that no person needs to confirm here. Absent: none. */
  accepted: acceptedSitesSchema.optional(),
}).strict();
export const signInNamesResponseSchema = z.object({ roles: z.array(signInNeedSchema).max(500) }).strict();
export type SignInNeed = z.infer<typeof signInNeedSchema>;
export type SignInNamesResponse = z.infer<typeof signInNamesResponseSchema>;

/**
 * What the account says now of the product a key is for. Setup asks each time it runs, and a runner that is going every half minute, so neither goes on with a name or an address
 * that was changed. `waitingFor`: why the runner takes no work at the moment, in its own words; Hoʻike passes it on to whoever waits for that runner. Absent: nothing holds it up.
 * `inUse`: the test accounts made by journeys that the runner signs in with now, by their making's id. An account is in use only once its check passed here, so one that Hoʻike never heard
 * the end of is known by it. Absent: the runner can't say (its secrets file can't be read, or it is setup that asks).
 */
export const accountRequestSchema = z.object({ contract, waitingFor: z.string().min(1).max(MAX_REASON).optional(), inUse: z.array(idSchema).max(5_000).optional() }).strict();
export type AccountRequest = z.infer<typeof accountRequestSchema>;
export const accountProductSchema = z.object({
  id: idSchema, key: z.string().min(1).max(200), name: z.string().min(1).max(1000),
  /** The address a runner of the person's own opens for it. Absent: it has none, and Hoʻike opens the product itself. */
  app: z.string().url().max(2000).regex(/^https?:/, 'must be an http or https address').optional(),
}).strict();
/** The sessions that people made on this runner and that the product still uses, by role and environment. The runner deletes any other it keeps for the product. */
export const ownSessionsSchema = z.array(z.object({ role: z.string().min(1).max(100), environment: idSchema }).strict()).max(5_000);
export type OwnSessions = z.infer<typeof ownSessionsSchema>;
/**
 * The test accounts made by journeys on this key's runners, by their making's id. The runner deletes the values of those that are `unwanted`, pending ones too, and touches no other: one
 * that isn't listed stays. `made`: Hoʻike's record has it as the account of its role there. Until then the runner keeps the values it took the place of, and takes them back into use if the
 * new account turns out to be unwanted. An unwanted one is listed for as long as a runner that was away may still hold its values.
 */
export const testAccountsSchema = z.array(z.object({ id: idSchema, role: z.string().min(1).max(100), environment: idSchema, made: z.literal(true).optional(), unwanted: z.literal(true).optional() }).strict()).max(5_000);
export type TestAccounts = z.infer<typeof testAccountsSchema>;
/** The first two are absent for a key that is for no one product: a whole workspace's, or Hoʻike's own runner's. `testAccounts` is absent for Hoʻike's own runner's alone. */
export const accountResponseSchema = z.object({ product: accountProductSchema.optional(), ownSessions: ownSessionsSchema.optional(), testAccounts: testAccountsSchema.optional() }).strict();
export type AccountProduct = z.infer<typeof accountProductSchema>;
export type AccountResponse = z.infer<typeof accountResponseSchema>;

/**
 * Setup's proof that the runner can open the product's address, asked with the runner's own key: Hoʻike has that runner open it, as a visitor. `checking`: it is still going on,
 * and asking again waits for the same check.
 */
export const reachCheckRequestSchema = z.object({ contract, waitMs: z.number().int().min(0).max(RUNNER_LIMITS.claimWaitMs) }).strict();
export const reachCheckResponseSchema = z.object({
  state: z.enum(['reached', 'not_reached', 'no_runner', 'not_checked', 'checking']),
  address: z.string().max(2000).optional(),
  reason: z.string().max(2000).optional(),
  /** How long the page took to open. */
  seconds: z.number().min(0).optional(),
  /** The runner has no working browser: nothing is known of the address. */
  browserFailed: z.literal(true).optional(),
}).strict();
export type ReachCheckResponse = z.infer<typeof reachCheckResponseSchema>;

/**
 * Setup's first journey: a visitor opens the product's public pages, on the key's own runner, and changes nothing. Without `journeyRunId` it is started, or the one that is going
 * is answered; with it, that one is read. The request has no other field: what is opened, where and as whom is Hoʻike's to say.
 */
export const visitorJourneyRequestSchema = z.object({ contract, journeyRunId: idSchema.optional() }).strict();
export const visitorJourneyResponseSchema = z.discriminatedUnion('state', [
  z.object({ state: z.literal('refused'), reason: z.string().max(2000) }).strict(),
  z.object({
    state: z.enum(['going', 'passed', 'failed', 'stopped']),
    journeyRunId: idSchema,
    /** Where to watch it, and read it afterward. Absent: this Hoʻike has no public address. */
    url: z.string().url().max(2000).optional(),
    seconds: z.number().min(0).optional(),
    /** Why it failed, or stopped before it could say. */
    reason: z.string().max(2000).optional(),
  }).strict(),
]);
export type VisitorJourneyResponse = z.infer<typeof visitorJourneyResponseSchema>;

/** A picture to upload. There is no field for a key or a file name: Hoʻike chooses where it goes. */
const uploadFile = z.object({
  /** The runner's own name for it in this request, to match the answer. */
  ref: idSchema,
  step: z.number().int().min(0),
  contentType: z.enum(['image/png', 'image/jpeg']),
  bytes: z.number().int().min(1).max(RUNNER_LIMITS.pictureBytes),
  sha256: sha256Schema,
  takenAt: timeSchema,
}).strict();
export const uploadRequestSchema = z.object({ contract, ...lease, files: z.array(uploadFile).min(1).max(RUNNER_LIMITS.uploadsPerRequest) }).strict()
  .refine((r) => new Set(r.files.map((f) => f.ref)).size === r.files.length, { message: 'two files have one ref', path: ['files'] });
const answered = {
  ref: idSchema,
  /** What the step event calls the picture. */
  pictureId: idSchema,
};
export const uploadResponseSchema = z.object({
  uploads: z.array(z.discriminatedUnion('have', [
    /** Hoʻike has a picture of this product with exactly this checksum, so nothing is sent. */
    z.object({ ...answered, have: z.literal(true) }).strict(),
    z.object({
      ...answered,
      have: z.literal(false),
      method: z.literal('PUT'),
      url: z.string().url().max(8000).regex(/^https?:/, 'must be an http or https address'),
      /** Sent as they are: they bind the link to this size, type and checksum. */
      headers: z.record(z.string()),
      expiresAt: timeSchema,
    }).strict(),
  ])),
}).strict();
export type UploadRequest = z.infer<typeof uploadRequestSchema>;
export type UploadResponse = z.infer<typeof uploadResponseSchema>;

/** The archive a runner uploads (`capture/recording.ts`): the scrubbed pictures of a run and, last, when each was drawn. Hoʻike makes the video of it. */
export const RECORDING_TYPE = 'application/x-tar';
/** Asks where the recording of the job goes: once, at its end. There is no field for a step, a key or a file name. */
export const recordingRequestSchema = z.object({
  contract, ...lease,
  contentType: z.literal(RECORDING_TYPE),
  bytes: z.number().int().min(1).max(RUNNER_LIMITS.recordingBytes),
  sha256: sha256Schema,
  /** When the recording starts: once the sign-in was over. */
  startedAt: timeSchema,
}).strict();
export const recordingResponseSchema = z.object({
  /** What the `recording` event calls it. */
  recordingId: idSchema,
  method: z.literal('PUT'),
  url: z.string().url().max(8000).regex(/^https?:/, 'must be an http or https address'),
  /** Sent as they are: they bind the link to this size, type and checksum. */
  headers: z.record(z.string()),
  expiresAt: timeSchema,
}).strict();
export type RecordingRequest = z.infer<typeof recordingRequestSchema>;
export type RecordingResponse = z.infer<typeof recordingResponseSchema>;

/** Does somebody watch this job? `watching` is what the runner believes: the answer comes at once when that is wrong, and is held open up to `liveWaitMs` otherwise. */
export const liveRequestSchema = z.object({ contract, ...lease, watching: z.boolean() }).strict();
/** The answer to that, and to each frame. */
export const liveResponseSchema = z.object({ state: leaseState, watching: z.boolean() }).strict();
export type LiveRequest = z.infer<typeof liveRequestSchema>;
export type LiveResponse = z.infer<typeof liveResponseSchema>;

/**
 * A live frame: `POST /runner/v1/frames/<jobId>/<leaseId>` with a JPEG of at most `frameBytes` as its body, or no body when nothing of the page may be shown (`held`, `sign_in`) or there is no picture of it (`none`: the run
 * can't be filmed, or its picture is too large).
 * It is outside the event log, and nothing of it is stored.
 */
export const framePath = (jobId: string, leaseId: string): string => `/runner/v1/frames/${encodeURIComponent(jobId)}/${encodeURIComponent(leaseId)}`;
export const FRAME_TYPE = 'image/jpeg';
export const FRAME_STATES = ['shown', 'held', 'sign_in', 'none'] as const;
const wholeNumber = z.string().regex(/^\d{1,15}$/).transform(Number);
/** Its headers, the only ones that are read. */
export const frameHeadersSchema = z.object({ 'x-hoike-frame-seq': wholeNumber, 'x-hoike-frame-at': wholeNumber, 'x-hoike-frame-state': z.enum(FRAME_STATES) }).strict();
export type FrameHeaders = z.infer<typeof frameHeadersSchema>;
