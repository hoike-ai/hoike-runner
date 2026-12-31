import type { z } from 'zod';
import { PublicAddressError, assertPublicHttpUrl, type LookupAll } from '../net/public-address.js';
import { jobSchema, type Job } from './job.js';
import { REFUSAL_CODES, bareHost, bytesOf, hostOf, originOf, type Refusal, type RefusalCode } from './parts.js';
import { jobEventSchema, type JobEvent } from './result.js';
import { HOSTED_STEP_SECRETS } from '../secrets/step-secrets.js';
import { DEFAULT_RUNNER_SETTINGS, onHost, writeModeVerdict, type RunnerKeyType, type RunnerSettings } from './safety.js';
import { sessionAnswerSchema, sessionCommandSchema, type SessionAnswer, type SessionCommand } from './session.js';
import { RUNNER_LIMITS } from './transport.js';
import { CONTRACT_VERSION } from './version.js';

// The one way in for a job. Hoʻike calls `acceptJob` before it hands a job out, and the runner calls it again before it opens a browser (section 6: refused on both sides).

export type Accepted<K extends string, T> = ({ ok: true } & Record<K, T>) | ({ ok: false } & Refusal);

const refused = (code: RefusalCode, message: string): { ok: false } & Refusal => ({ ok: false, code, message });

const isCode = (v: unknown): v is RefusalCode => (REFUSAL_CODES as readonly unknown[]).includes(v);

/** The first problem in words, with the code it carries. A safety refusal goes before a mere mistake in the shape. */
function refusalOf(error: z.ZodError): Refusal {
  const read = error.issues.map((i) => ({ i, code: 'params' in i && isCode(i.params?.['refusal']) ? i.params['refusal'] : ('invalid' as const) }));
  const first = read.find((r) => r.code !== 'invalid') ?? read[0]!;
  const at = first.i.path.join('.');
  return { code: first.code, message: at === '' || first.code !== 'invalid' ? first.i.message : `${at}: ${first.i.message}` };
}

function parse<T>(schema: z.ZodType<T, z.ZodTypeDef, unknown>, raw: unknown, what: string, maxBytes: number): Accepted<'value', T> {
  const contract = (raw as { contract?: unknown } | null | undefined)?.contract;
  if (contract !== CONTRACT_VERSION) return refused('contract_version', `this ${what} is written in contract version ${String(contract)}, and this side reads version ${String(CONTRACT_VERSION)}`);
  if (bytesOf(raw) > maxBytes) return refused('invalid', `this ${what} is larger than ${String(maxBytes)} bytes`);
  const res = schema.safeParse(raw);
  return res.success ? { ok: true, value: res.data } : { ok: false, ...refusalOf(res.error) };
}

/** Every address the job would make the browser visit. */
const addressesOf = (job: Job): string[] => [...new Set([
  job.target.baseUrl, ...Object.values(job.target.baseUrls), ...job.target.allowedOrigins, ...job.safety.rules.identityOrigins,
  ...(job.kind === 'crawl' ? job.work.startUrls : []),
  ...(job.signIn.how !== 'visitor' ? job.signIn.origins : []),
])];

const originsOf = (urls: readonly string[]): string[] => [...new Set(urls.map((u) => originOf(u) ?? u))];

export interface AcceptContext {
  /** On Hoʻike's side, from the runner's key row. On the hosted runner, `hosted`, from how its image is configured. Never from the job. */
  keyType: RunnerKeyType;
  /** The runner's own settings, on the runner's side: a site its owner marked as live is only looked at. */
  settings?: RunnerSettings;
  /**
   * Only Hoʻike's side sets this: it can't see the runner's settings, so whether a site is marked live is left to the runner, which asks again.
   */
  sitesCheckedByRunner?: true;
  /** A seam for tests. */
  lookup?: LookupAll;
  /**
   * Only the hosted runner itself, and only when it is behind its egress proxy, sets this: with no DNS on its network (EAI_AGAIN) a name is left to the proxy, which
   * refuses private addresses on every connection. Hoʻike's side never sets it, so it keeps the full check.
   */
  deferWithoutDns?: boolean;
}

/** Checks a job's shape and everything it would be allowed to do. Nothing may open a browser for a job this refuses. */
export async function acceptJob(raw: unknown, ctx: AcceptContext): Promise<Accepted<'job', Job>> {
  const parsed = parse(jobSchema, raw, 'job', RUNNER_LIMITS.jobBytes);
  if (!parsed.ok) return parsed;
  const job = parsed.value;
  const settings = ctx.settings ?? DEFAULT_RUNNER_SETTINGS;

  // Any of the product's environments may be opened, whatever its kind. What is refused is a host the job itself, or this runner's owner, says to stay away from.
  const addresses = addressesOf(job);
  const denied = addresses.find((u) => onHost(u, [...job.target.refusedHosts, ...settings.refusedHosts]));
  if (denied !== undefined) return refused('env_refused', `${new URL(denied).hostname} is on the list of hosts this runner never opens (refusedHosts), so the environment ${job.target.environment.name} can't be opened here.`);

  const { writes, rules } = job.safety;
  const leftToRunner = writes === 'open' && ctx.keyType === 'customer' && ctx.sitesCheckedByRunner === true;
  const mode = leftToRunner ? { ok: true as const } : writeModeVerdict(writes, { from: 'job', keyType: ctx.keyType, origins: writes === 'open' ? originsOf(addresses) : job.target.allowedOrigins, settings, verifiedHosts: job.safety.verifiedHosts });
  if (!mode.ok) return refused('writes_not_allowed', mode.why);

  if (ctx.keyType === 'hosted') {
    if (job.signIn.how === 'own_session') return refused('invalid', 'Hoʻike\'s own runner keeps no session that a person made: only the runner they signed in on does.');
    if (job.making !== undefined) return refused('invalid', 'Hoʻike\'s own runner keeps no values, so it makes no test account: only the customer\'s own runner does.');
    if (job.target.previewAccess !== undefined) return refused('invalid', 'Hoʻike\'s own runner has no secret that opens a protected preview: only the customer\'s own runner does.');
    // An exception to "no writes" is a way to write. The hosted runner takes none, but for the calls a customer said only read, on hosts that customer proved are theirs.
    const verified = (job.safety.verifiedHosts ?? []).map(bareHost);
    if (rules.readCalls.length > 0 && !rules.origins.every((o) => verified.includes(hostOf(o)!))) return refused('writes_not_allowed', 'Hoʻike\'s own runner sends the calls listed as only reading only where every address is verified. Verify them on the environment’s Settings tab, or use your own runner.');
    if (!rules.everyPath || rules.ignoredPaths.length > 0) return refused('writes_not_allowed', 'Hoʻike\'s own runner refuses every write on every path, and this job makes an exception.');
    // Its values are for the sign-in alone: a step of the journey that typed one would put it in a picture. The customer's own runner types them in steps.
    if ((job.kind === 'journey' || job.kind === 'sweep') && JSON.stringify(job.work.steps).includes('{{secret.'))return refused('invalid', `${HOSTED_STEP_SECRETS}.`);
    for (const url of addresses) {
      try {
        // On the hosted runner itself (`ctx.deferWithoutDns`), behind the egress proxy, which resolves names and refuses private addresses on every
        // connection, a network with no DNS of its own (EAI_AGAIN) is not a reason to refuse. Anywhere else, the name must resolve to public addresses here.
        await assertPublicHttpUrl(url, { ...(ctx.lookup ? { lookup: ctx.lookup } : {}), deferWithoutDns: ctx.deferWithoutDns === true });
      } catch (err) {
        if (err instanceof PublicAddressError) return refused('env_not_public', err.message);
        throw err;
      }
    }
  }
  return { ok: true, job };
}

/** Checks one event: its version, size and shape. The lease is Hoʻike's to check. */
export function acceptEvent(raw: unknown): Accepted<'event', JobEvent> {
  const parsed = parse(jobEventSchema, raw, 'event', RUNNER_LIMITS.batchBytes);
  return parsed.ok ? { ok: true, event: parsed.value } : parsed;
}

/** Checks one command to a live session: its version, size and shape. Whether its session exists, and what it may do there, is the session service's to check. */
export function acceptSessionCommand(raw: unknown): Accepted<'command', SessionCommand> {
  const parsed = parse(sessionCommandSchema, raw, 'command', RUNNER_LIMITS.commandBytes);
  return parsed.ok ? { ok: true, command: parsed.value } : parsed;
}

/** Checks a live session's answer, on Hoʻike's side. */
export function acceptSessionAnswer(raw: unknown): Accepted<'answer', SessionAnswer> {
  const parsed = parse(sessionAnswerSchema, raw, 'answer', RUNNER_LIMITS.answerBytes);
  return parsed.ok ? { ok: true, answer: parsed.value } : parsed;
}
