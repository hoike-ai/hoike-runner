import { z } from 'zod';
import { SECRET_REF } from '../control/step-schema.js';
import { JOB_KINDS, jobSchema } from './job.js';
import { idSchema, sha256Schema, timeSchema } from './parts.js';
import { jobEventSchema } from './result.js';
import { MIN_SECRET_LENGTH } from './safety.js';
import { sessionAnswerSchema, sessionCommandSchema } from './session.js';
import { secretRef } from './sign-in.js';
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
} as const;

const contract = z.literal(CONTRACT_VERSION);
const lease = { jobId: idSchema, leaseId: idSchema };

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
   * update of its computer's runner is under way) or `job` (it updates between jobs, and one is running). A Hoʻike from before them refuses a request that has them; the runner
   * then asks again without.
   */
  release: z.number().int().min(0).max(99_999_999_999_999).optional(),
  updateWait: z.enum(['limited', 'busy', 'job']).optional(),
}).strict();
export type RunnerInfo = z.infer<typeof runnerInfoSchema>;

/**
 * Hoʻike's current runner release, offered when it differs from the runner's `source`: the public package to install and the source commit it must carry. The runner checks both itself
 * before it installs anything (`update/release.ts`); this is a hint, never an authority.
 * `release` (optional and additive): the release number stamped into it, sent only to a runner that reports its own `release` (one that reads it), so that a runner can refuse an
 * older release before it waits for its jobs to end. The number in what it downloads is still checked.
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
const leasedSecretsSchema = z.record(z.string().refine((n) => SECRET_REF.test(secretRef(n)), { message: 'not a secret name' }), z.string().min(MIN_SECRET_LENGTH).max(MAX_SECRET_LENGTH));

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
     * job is checked, logged by id and kept; nothing keeps these.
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
 * The secrets a customer's runner needs for the roles it may sign in as: names only, each with the role and product that need it, so the runner can say at start which ones it
 * lacks. Hoʻike never learns which ones it has. A hosted key is told none: its values come with each lease.
 */
export const signInNamesRequestSchema = z.object({ contract }).strict();
export const signInNeedSchema = z.object({
  product: z.string().min(1).max(200), role: z.string().min(1).max(100), roleName: z.string().max(200),
  names: z.array(z.string().refine((n) => SECRET_REF.test(secretRef(n)), 'a secret name')).max(50),
  /** The environment the values are for: its test account may have others than the next one's. Absent: any environment. */
  environment: z.object({ id: idSchema, name: z.string().min(1).max(200) }).strict().optional(),
}).strict();
export const signInNamesResponseSchema = z.object({ roles: z.array(signInNeedSchema).max(500) }).strict();
export type SignInNeed = z.infer<typeof signInNeedSchema>;
export type SignInNamesResponse = z.infer<typeof signInNamesResponseSchema>;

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
