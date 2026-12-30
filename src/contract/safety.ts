import { z } from 'zod';
import type { RequestGuardSpec } from '../core/driver.js';
import type { RequestClass, WriteAllowance, WritePolicy, WriteRequestRef } from '../core/write-policy.js';
import { isAllowedUrl } from '../net/origin.js';
import { holdsForm } from '../secrets/match.js';
import { CALL_METHODS, isListedCall, type AppCall } from './calls.js';
import { bareHost, hostOf, hostSchema, originOf, originSchema, patternSchema } from './parts.js';

// Safety as data. What an adapter answers with functions, a job carries as rules, and both what the in-page guard blocks and how a
// request is judged afterwards are worked out from the SAME rules here, so the two cannot disagree.

// ---------------------------------------------------------------- what can never be turned off

/**
 * No setting, job, step, script or person turns these off. They are not fields of a job, so a job cannot leave one out or weaken it.
 * `addressVerdict` is the check behind the first two, and `secretsFoundIn` (with the result schemas, which have no field for a secret) the one behind the third.
 */
export const NEVER_OVERRIDABLE = [
  { id: 'stay_on_allowed_origins', rule: 'The browser stays on the origins the target allows.' },
  { id: 'never_open_refused_hosts', rule: 'A host on the list of refused hosts is never opened.' },
  { id: 'never_record_secrets', rule: 'A test password, cookie or other secret is never written to a log, a result or a file.' },
] as const;
export type NeverOverridable = (typeof NEVER_OVERRIDABLE)[number]['id'];

// ---------------------------------------------------------------- who runs it, and write modes

/**
 * Hoʻike's own runner, or a customer's. It comes from the runner's key on Hoʻike's side, and from how the hosted image is configured on the runner's. No job, claim or
 * event has a field for it.
 */
export const RUNNER_KEY_TYPES = ['hosted', 'customer'] as const;
export type RunnerKeyType = (typeof RUNNER_KEY_TYPES)[number];

/**
 * `none`: every write is refused. `open`: writes on the target's origins, listed in the result, not cleaned up. `scoped`: only the listed writes; Hoʻike no longer sends it,
 * and released runners still name it.
 */
export const CONTRACT_WRITE_MODES = ['none', 'scoped', 'open'] as const;
export type ContractWriteMode = (typeof CONTRACT_WRITE_MODES)[number];

/** The write mode a job may ask for. `open` is for a journey only (`jobSchema`), on a customer's runner, and never on a site its settings mark live (`writeModeVerdict`). */
export const jobWriteModeSchema = z.enum(CONTRACT_WRITE_MODES);

// ---------------------------------------------------------------- the rules about requests

const why = z.string().min(1).max(300);

export const requestRulesSchema = z.object({
  /** The app's own origins. A request to any other is not judged. */
  origins: z.array(originSchema).min(1).max(50),
  /** True: a POST, PUT, PATCH or DELETE to any path is a write (an app nobody has described). False: only under `/api`. */
  everyPath: z.boolean(),
  /** Paths that are never the app's data (build files, error reporting). */
  ignoredPaths: z.array(patternSchema).max(100),
  /** Calls that only read, though their method could write: a person said so in the product's settings. Sent in every mode, and never counted as a write. */
  readCalls: z.array(z.object({ method: z.enum(CALL_METHODS), path: patternSchema }).strict()).max(100),
  /** The writes a `scoped` job may make. */
  allowed: z.array(z.object({ method: z.enum(['POST', 'PUT', 'PATCH', 'DELETE']), path: patternSchema }).strict()).max(500),
  /** What is said of a write that is not allowed. */
  whyNot: why,
  /** Calls never sent, whatever the mode: they email people, or cost money. */
  denied: z.object({
    procedures: z.array(z.object({ name: z.string().min(1).max(200), why }).strict()).max(200),
    paths: z.array(z.object({ path: patternSchema, why }).strict()).max(200),
  }).strict(),
  /** Address globs the browser aborts by itself (billing, outbound mail). */
  blockedRoutes: z.array(z.string().min(1).max(300)).max(100),
  /** Sign-in provider pages the browser may read, and never submit. */
  identityOrigins: z.array(originSchema).max(20),
  /** Addresses that are never opened because they contain this text (an account nobody may touch). */
  refusedAddresses: z.array(z.object({ contains: z.string().min(1).max(200), why }).strict()).max(200),
}).strict();
export type RequestRules = z.infer<typeof requestRulesSchema>;

/** The rules of an app Hoʻike knows nothing about: look, and send nothing by an unsafe method. What the `web` adapter enforces. `readCalls`: what its people said only reads. */
export const readOnlyRules = (origins: readonly string[], readCalls: readonly AppCall[] = []): RequestRules => ({
  origins: [...origins], everyPath: true, ignoredPaths: [], readCalls: [...readCalls], allowed: [], whyNot: 'Hoʻike only reads this app',
  denied: { procedures: [], paths: [] }, blockedRoutes: [], identityOrigins: [], refusedAddresses: [],
});

/** The methods HTTP calls safe, which ask for no change. QUERY is a read with a body (RFC 10008). An app can still write on one: a read-only run blocks changes sent by unsafe methods, and no more. */
export const SAFE_METHODS = ['GET', 'HEAD', 'OPTIONS', 'QUERY'] as const;
export const isSafeMethod = (method: string): boolean => (SAFE_METHODS as readonly string[]).includes(method.toUpperCase());
const matches = (patterns: readonly string[], path: string): boolean => patterns.some((p) => new RegExp(p).test(path));

/** Is this request a read, a write, or none of the app's business? */
export function classifyRequest(rules: RequestRules, method: string, url: string): RequestClass {
  if (!rules.origins.includes(originOf(url) ?? '')) return 'ignore';
  const path = new URL(url).pathname;
  if (matches(rules.ignoredPaths, path)) return 'ignore';
  if (isSafeMethod(method)) return 'read';
  if (!rules.everyPath && path !== '/api' && !path.startsWith('/api/')) return 'ignore';
  return isListedCall(rules.readCalls, method, path) ? 'read' : 'write';
}

/** May this write be made in this mode? */
export function writeAllowance(rules: RequestRules, mode: ContractWriteMode, req: WriteRequestRef): WriteAllowance {
  if (mode === 'open') return { ok: true };
  const path = req.path.split(/[?#]/)[0]!;
  const listed = mode === 'scoped' && rules.allowed.some((a) => a.method === req.method.toUpperCase() && new RegExp(a.path).test(path));
  return listed ? { ok: true } : { ok: false, why: rules.whyNot };
}

/** What the in-page guard enforces in a browser of this mode. */
export function guardSpecOf(rules: RequestRules, mode: ContractWriteMode): RequestGuardSpec {
  return {
    origins: [...rules.origins],
    blockUnsafe: mode === 'none',
    ...(rules.everyPath ? { blockEveryPath: true } : {}),
    // A read-only browser still loads the app's pages.
    ...(mode === 'none' ? { letReads: true, ...(rules.readCalls.length > 0 ? { readCalls: rules.readCalls.map((c) => ({ ...c })) } : {}) } : {}),
    allowUnsafePaths: [...rules.ignoredPaths],
    deniedProcedures: rules.denied.procedures.map((d) => ({ proc: d.name, why: d.why })),
    deniedPaths: rules.denied.paths.map((d) => ({ pattern: d.path, why: d.why })),
    ...(rules.identityOrigins.length > 0 ? { identityOrigins: [...rules.identityOrigins] } : {}),
  };
}

/** Why an address is refused by the rules' own list, or undefined. */
export function refusedAddress(rules: RequestRules, url: string): string | undefined {
  let text = url;
  try { text = decodeURIComponent(url); } catch { /* judged as written */ }
  text = text.toLowerCase();
  return rules.refusedAddresses.find((r) => text.includes(r.contains.toLowerCase()))?.why;
}

/** The rules as the `WritePolicy` the step engine and the guards read. */
export const writePolicyOf = (rules: RequestRules, mode: ContractWriteMode): WritePolicy => ({
  classify: (method, url) => classifyRequest(rules, method, url),
  allowed: (req) => writeAllowance(rules, mode, req),
  blockedRoutes: [...rules.blockedRoutes],
  requestGuard: () => guardSpecOf(rules, mode),
  refusedAddress: (url) => refusedAddress(rules, url),
});

// ---------------------------------------------------------------- addresses

/** One address, many spellings: an IPv4-mapped IPv6 address (`[::ffff:cb00:7105]`, as a browser writes it) is its IPv4 address. */
const unmapped = (host: string): string => {
  const m = /^\[::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})\]$/.exec(host);
  if (m === null) return host;
  const [hi, lo] = [parseInt(m[1]!, 16), parseInt(m[2]!, 16)];
  return `${String(hi >> 8)}.${String(hi & 255)}.${String(lo >> 8)}.${String(lo & 255)}`;
};

const isLocalhostHost = (host: string): boolean => /(^|\.)localhost$/.test(host) || /^127(\.\d{1,3}){3}$/.test(host) || host === '[::1]' || host === '0.0.0.0' || host === '0' || host === '[::]';

/** A host as sites are compared by it: every localhost spelling (`localhost`, `app.localhost`, `127.x.y.z`, `[::1]`, and `0.0.0.0`, `0`, `[::]`, which reach the same machine) is one host, and a mapped address is its IPv4 one. */
const siteHost = (url: string): string | undefined => {
  const host = hostOf(url);
  if (host === undefined) return undefined;
  const plain = unmapped(host);
  return isLocalhostHost(plain) ? 'localhost' : plain;
};

/** A bare host (a refused host from the settings,the host of a proxied request) in the form `siteHost` compares. An IPv6 address may come with or without its brackets. */
export const siteHostOf = (host: string): string => siteHost(`http://${host.includes(':') && !host.startsWith('[') ? `[${host}]` : host}`) ?? bareHost(host);

/** Is this address on one of these hosts, however either is written? */
export const onHost = (url: string, hosts: readonly string[]): boolean => {
  const host = siteHost(url);
  return host !== undefined && hosts.some((h) => siteHostOf(h) === host);
};

export type AddressVerdict = { ok: true } | { ok: false; rule: NeverOverridable | 'refused_address'; why: string };

/** May the browser load this address? The runner asks before every navigation, whatever made it. */
export function addressVerdict(url: string, target: { allowedOrigins: readonly string[]; refusedHosts: readonly string[] }, rules?: RequestRules): AddressVerdict {
  if (onHost(url, target.refusedHosts)) return { ok: false, rule: 'never_open_refused_hosts', why: `${hostOf(url)!} is a refused host` };
  if (!isAllowedUrl(url, target.allowedOrigins)) return { ok: false, rule: 'stay_on_allowed_origins', why: 'this address is outside the target' };
  const refused = rules === undefined ? undefined : refusedAddress(rules, url);
  return refused === undefined ? { ok: true } : { ok: false, rule: 'refused_address', why: refused };
}

// ---------------------------------------------------------------- secrets

/** Shorter values would match ordinary text, so they are not looked for. */
export const MIN_SECRET_LENGTH = 4;

/** How a secret's value may be written: as it is, in an address, in a form's body, inside JSON, in HTML, and as base64. */
export function secretForms(value: string): string[] {
  const uri = encodeURIComponent(value);
  const html = value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  return [...new Set([value, uri, uri.replace(/%[0-9A-F]{2}/g, (m) => m.toLowerCase()), new URLSearchParams({ v: value }).toString().slice(2), JSON.stringify(value).slice(1, -1), html, html.replace(/'/g, '&#39;'), Buffer.from(value).toString('base64')])];
}

/**
 * The one refusal of text written in a step that holds a saved secret's value. It names no secret and says nothing of why, and every such refusal (a password field or any
 * other, a fill, a type, a raw command, a script) reads the same, so a refusal tells a guesser no more than "refused".
 */
export const TEXT_REFUSED = "sensitive_field: this text can't be typed here; use {{secret.<name>}} for passwords";

/** The NAMES of the secrets whose values appear anywhere in `value` (an event about to be sent, a file about to be written), in any of `secretForms`. */
export function secretsFoundIn(value: unknown, secrets: Readonly<Record<string, string>>): string[] {
  const texts: string[] = [];
  const walk = (v: unknown): void => {
    if (typeof v === 'string') texts.push(v);
    else if (Array.isArray(v)) v.forEach(walk);
    else if (v !== null && typeof v === 'object') for (const [k, x] of Object.entries(v)) { texts.push(k); walk(x); }
  };
  walk(value);
  return Object.entries(secrets)
    .filter(([, s]) => s.length >= MIN_SECRET_LENGTH && secretForms(s).some((f) => texts.some((t) => holdsForm(t, f, s))))
    .map(([name]) => name);
}

// ---------------------------------------------------------------- direct use: test site or live site

export const SITE_MARKINGS = ['test', 'live'] as const;
export type SiteMarking = (typeof SITE_MARKINGS)[number];

/** A settings file from before contract 11 calls the refused hosts `productionHosts`. It must keep refusing them. */
const withRefusedHosts = (file: unknown): unknown => {
  if (file === null || typeof file !== 'object' || !('productionHosts' in file) || 'refusedHosts' in file) return file;
  const { productionHosts, ...rest } = file;
  return { ...rest, refusedHosts: productionHosts };
};

/** What the person who runs a runner has decided, kept in the runner's own settings. Hoʻike never sends or changes it. */
export const runnerSettingsSchema = z.preprocess(withRefusedHosts, z.object({
  /**
   * The answer given for each site: a test site, or a live one (look only). `unattendedWrites` is read so that files which have it still load, and means nothing now:
   * a journey from Hoʻike may change data on any site that is not marked live.
   */
  sites: z.array(z.object({ origin: originSchema, marking: z.enum(SITE_MARKINGS), unattendedWrites: z.boolean().optional() }).strict()).max(500)
    .refine((s) => new Set(s.map((x) => x.origin)).size === s.length, { message: 'a site is listed twice' }),
  /** Permission for `open` writes on sites marked as test sites, when Claude uses the runner directly. It never allows a job from Hoʻike. */
  allowOpenWrites: z.boolean(),
  /** Hosts that stay refused, whatever a site is marked. */
  refusedHosts: z.array(hostSchema).max(1000),
}).strict());
export type RunnerSettings = z.infer<typeof runnerSettingsSchema>;
export const DEFAULT_RUNNER_SETTINGS: RunnerSettings = { sites: [], allowOpenWrites: false, refusedHosts: [] };

/** An origin as markings are compared: the browser's own form (lower case, default port dropped) without the final dot of the host. */
export const normalOrigin = (url: string): string | undefined => {
  const o = originOf(url);
  const h = hostOf(url);
  if (o === undefined || h === undefined) return undefined;
  const u = new URL(o);
  return `${u.protocol}//${u.hostname.includes(':') ? u.hostname : h}${u.port === '' ? '' : `:${u.port}`}`;
};

/** The marking of this origin. When several entries match, `live` wins: a file that lists a site both ways is read as the safer one. */
export const siteMarking = (url: string, settings: RunnerSettings): SiteMarking | undefined => {
  const at = normalOrigin(url);
  if (at === undefined) return undefined;
  const found = settings.sites.filter((s) => normalOrigin(s.origin) === at);
  return found.some((s) => s.marking === 'live') ? 'live' : found[0]?.marking;
};

/** A site marked live on the same host as this address, whatever its scheme or port. All of localhost is one host. */
export const liveOnSameHost = (url: string, settings: RunnerSettings): string | undefined => {
  const host = siteHost(url);
  return host === undefined ? undefined : settings.sites.find((s) => s.marking === 'live' && siteHost(s.origin) === host)?.origin;
};

/** The hosts of every site marked live. While a job changes a site with nobody watching, its browser reaches none of them. */
export const liveHosts = (settings: RunnerSettings): string[] => settings.sites.filter((s) => s.marking === 'live').flatMap((s) => hostOf(s.origin) ?? []);

const isLocalhost = (url: string): boolean => siteHost(url) === 'localhost';

/** The sites a job may change, as "one writing journey at a time per site" counts them: by host, all of localhost being one. Sorted, with no repeats. */
export const sitesWritten = (origins: readonly string[]): string[] => [...new Set(origins.map((o) => siteHost(o) ?? o))].sort();

export type DirectUseVerdict =
  | { verdict: 'open'; marking?: SiteMarking }
  /** Not opened until the person says which it is. */
  | { verdict: 'ask'; origin: string; question: string }
  | { verdict: 'refused'; why: string };

/** May a runner with no account open this address? Localhost, yes. Any other address, only once it has been marked. */
export function directUseVerdict(url: string, settings: RunnerSettings): DirectUseVerdict {
  const origin = originOf(url);
  if (origin === undefined || !/^https?:/.test(origin)) return { verdict: 'refused', why: 'only http and https addresses are opened' };
  if (onHost(url, settings.refusedHosts)) return { verdict: 'refused', why: `${hostOf(url)!} is a refused host` };
  const marking = siteMarking(url, settings);
  if (marking !== undefined) return { verdict: 'open', marking };
  if (isLocalhost(url)) return { verdict: 'open' };
  return { verdict: 'ask', origin, question: `Is ${origin} a test site or a live site? On a live site the runner blocks changes sent by unsafe methods (POST, PUT, PATCH, DELETE).` };
}

export type WriteModeVerdict = { ok: true } | { ok: false; why: string };

/** A journey from Hoʻike that changes data: refused only where the runner's settings mark a host live. No other setting is needed. */
function jobWriteVerdict(origins: readonly string[], settings: RunnerSettings): WriteModeVerdict {
  if (origins.length === 0) return { ok: false, why: 'This job names no site, so the runner can’t tell whether it may change one.' };
  for (const o of origins) {
    const live = liveOnSameHost(o, settings);
    if (live !== undefined) return { ok: false, why: `${live} is marked as a live site in the runner's settings, so the runner blocks changes sent by unsafe methods to that host.` };
  }
  return { ok: true };
}

/**
 * May this write mode be used? `from` is who asks: a job from Hoʻike, or Claude using the runner directly. `open` needs a customer's runner and no origin marked live. A job
 * needs nothing more, and no host of it may be marked live anywhere. Direct use also needs each origin marked a test site and `allowOpenWrites`. `origins` are all the job
 * would open. Hoʻike's own runner takes `open` only from a job, and only when every one of those is on a host the job says is verified (`verifiedHosts`).
 */
export function writeModeVerdict(mode: ContractWriteMode, at: { from: 'job' | 'direct'; keyType: RunnerKeyType; origins: readonly string[]; settings: RunnerSettings; verifiedHosts?: readonly string[] | undefined }): WriteModeVerdict {
  if (mode === 'none') return { ok: true };
  if (at.keyType === 'hosted') {
    const verified = new Set((at.verifiedHosts ?? []).map(bareHost));
    const proved = at.origins.length > 0 && at.origins.every((o) => { const h = hostOf(o); return h !== undefined && verified.has(h); });
    if (mode !== 'open' || at.from !== 'job' || !proved) return { ok: false, why: 'Hoʻike\'s own runner changes data only for a journey, and only where the domain of every address is verified. Verify them on the environment’s Settings tab, or use your own runner.' };
  }
  const live = at.origins.find((o) => siteMarking(o, at.settings) === 'live');
  if (live !== undefined) return { ok: false, why: `${live} is marked as a live site, so the runner only looks at it.` };
  if (mode === 'scoped') return at.from === 'job' ? { ok: true } : { ok: false, why: 'Scoped writes are only for a job from Hoʻike.' };
  if (at.from === 'job') return jobWriteVerdict(at.origins, at.settings);
  const unmarked = at.origins.find((o) => siteMarking(o, at.settings) !== 'test');
  if (at.origins.length === 0 || unmarked !== undefined) return { ok: false, why: `${unmarked ?? 'This site'} is not marked as a test site in the runner's settings.` };
  return at.settings.allowOpenWrites ? { ok: true } : { ok: false, why: 'The runner\'s settings do not allow open writes.' };
}
