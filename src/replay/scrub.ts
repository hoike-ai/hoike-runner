import type { BlockedWrite } from '../core/driver.js';
import type { NativeDialogRecord } from '../control/types.js';
import type { InitScriptEvent } from '../medium/browser/init-script-part.js';
import type { ReplayConsole, ReplayRequest } from './types.js';

/**
 * Scrubbing: allowlist, then redact. Pure. Applied at write time, never at read time, so nothing sensitive is ever stored.
 * Network entries are BUILT from an allowlist of fields; headers, post data, cookies, bodies and timings detail are never
 * read into the stored object.
 */

const REDACTED = '[redacted]';
const ELLIPSIS = '…';

const SECRET_NAME = /(token|key|secret|sig|signature|auth|code|session|sid|pass(word)?|jwt|credential|otp|nonce|state|ticket|__clerk)/i;
const JWT = /^eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*$/;
const LONG_TOKEN = /^[A-Za-z0-9_\-.~+/=]{24,}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** A path segment that names a credential flow: the segment AFTER it is a token even when it is a UUID. */
const CREDENTIAL_FLOW = /(invite|invitation|reset|password|verify|verification|confirm|magic|token|accept|activate|unsubscribe|login|signin|sso|callback)/i;

/**
 * Dotted words (`projects.studies.createFromConversation`, a tRPC procedure name): long, but made of letters only, which no credential is.
 * Without this a procedure of 24 characters or more was scrubbed to `…`, and the write policy then judged a call it should allow.
 */
const DOTTED_WORDS = /^[A-Za-z]+(?:\.[A-Za-z]+)+$/;

/** A value that looks like a credential: a JWT, or a long unbroken token. A plain UUID is an id, and dotted words are names, not secrets. */
export function looksSecret(value: string): boolean {
  if (UUID.test(value)) return false;
  if (JWT.test(value)) return true;
  return LONG_TOKEN.test(value) && !DOTTED_WORDS.test(value);
}

const encode = (s: string): string => encodeURIComponent(s).replace(/%2F/gi, '/');

const decoded = (s: string): string => {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
};

/** A run of characters a token is made of, wherever it sits: the delimiters around it (`\ } | ` ; & , " ( )` ...) are not part of it. */
const TOKEN_RUN = /[A-Za-z0-9_\-.~+=]{8,}/g;
const UUID_ANYWHERE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
/**
 * The words whose next path segment is a token whatever it looks like: the member link (`/m/<token>`), the join links and a review link
 * (`/studies/<id>/review/<token>`), whose tokens are shorter than anything the shape rule would take for one. Matched exactly, so `members`
 * and `reviews` are ordinary paths.
 */
const TOKEN_AFTER = /^(?:m|join|join-team|join-admins|review)$/i;

/** Does this text hold a token-shaped run (a JWT, a 24-character unbroken run), whatever stands next to it? */
const hasSecretRun = (text: string): boolean => (text.match(TOKEN_RUN) ?? []).some(looksSecret);

/**
 * One path segment, scrubbed by the SHAPE of what is in it, not of the segment as a whole: a token followed by a backslash, a brace, a pipe or
 * a backtick is still a token. A UUID is an id (/groups/<uuid>/members stays readable) unless the segment before it names a credential flow
 * (/invite/<uuid>, /reset-password/<uuid>): there it is the token itself. The segment after `m`, `join` or `review` is a token, whatever its shape.
 */
function scrubSegment(seg: string, previous: string | undefined): string {
  if (previous !== undefined && TOKEN_AFTER.test(previous) && seg !== '') return seg.replace(/^[A-Za-z0-9_\-.~+=%]+/, ELLIPSIS);
  let out = seg;
  if (previous !== undefined && CREDENTIAL_FLOW.test(previous)) out = out.replace(UUID_ANYWHERE, ELLIPSIS);
  out = out.replace(TOKEN_RUN, (run) => (looksSecret(run) ? ELLIPSIS : run));
  const d = decoded(seg);
  return d !== seg && looksSecret(d) ? ELLIPSIS : out;
}

/** Is a query value a secret: its name says so, or a token-shaped run is in it. */
const secretValue = (name: string, value: string): boolean => SECRET_NAME.test(name) || looksSecret(value) || hasSecretRun(value);

/**
 * A URL safe to store: no `user:pass@`, no `#fragment`; query parameter NAMES kept, values replaced by `…` when the name
 * or the value looks secret; path segments that look secret replaced by `…`. A relative URL stays relative.
 */
export function scrubUrl(raw: string, maxLength = 500): string {
  // blob:/filesystem: URLs wrap an inner URL (blob:https://host/<uuid>): scrub the inner one and keep the prefix.
  const wrapped = /^(blob|filesystem):(.+)$/i.exec(raw);
  if (wrapped) return `${wrapped[1]!.toLowerCase()}:${scrubUrl(wrapped[2]!, maxLength)}`.slice(0, maxLength);
  let out: string;
  try {
    const relative = !/^[a-z][a-z0-9+.-]*:/i.test(raw) && !raw.startsWith('//');
    const u = new URL(raw, 'http://relative.invalid');
    const segs = u.pathname.split('/');
    const path = segs.map((seg, i) => scrubSegment(seg, i > 0 ? segs[i - 1] : undefined)).join('/');
    const query = [...u.searchParams.entries()].map(([k, v]) => (v === '' ? encode(k) : `${encode(k)}=${secretValue(k, v) ? ELLIPSIS : encode(v)}`)).join('&');
    out = `${relative ? '' : u.origin}${path}${query !== '' ? `?${query}` : ''}`;
  } catch {
    // Not a URL after all: redact it as text, but without looking for URLs in it again (that found this one again and looped).
    out = redactSecrets(raw.split('#')[0] ?? '', false);
  }
  return out.length > maxLength ? `${out.slice(0, maxLength - 1)}${ELLIPSIS}` : out;
}

/**
 * A path found in text (`/groups/<id>/meetings?x=1`), scrubbed like the path of an address but as the text it is: nothing is parsed,
 * decoded or encoded again, so what is not secret comes back exactly as it was (a template token, a procedure name, an id), and the
 * trailing full stop of a sentence is not taken for part of it. A `#fragment` is dropped, as in an address.
 */
function scrubPathText(raw: string): string {
  const tail = /[.,;:!?]+$/.exec(raw)?.[0] ?? '';
  const body = raw.slice(0, raw.length - tail.length);
  const hash = body.indexOf('#');
  const noHash = hash === -1 ? body : body.slice(0, hash);
  const q = noHash.indexOf('?');
  const segs = (q === -1 ? noHash : noHash.slice(0, q)).split('/');
  const path = segs.map((seg, i) => scrubSegment(seg, i > 0 ? segs[i - 1] : undefined)).join('/');
  const query = q === -1 ? '' : noHash.slice(q + 1).split('&').map((pair) => {
    const eq = pair.indexOf('=');
    if (eq === -1) return hasSecretRun(pair) ? ELLIPSIS : pair;
    const name = pair.slice(0, eq);
    const value = pair.slice(eq + 1);
    return value === '' ? pair : `${name}=${secretValue(decoded(name), decoded(value)) ? ELLIPSIS : value}`;
  }).join('&');
  return `${path}${q !== -1 ? `?${query}` : ''}${tail}`;
}

const URL_IN_TEXT = /https?:\/\/[^\s"'<>)\]]+/gi;
// `=` is not part of a token run: it ends the name of a pair (`next=/groups/<id>`), and only trails base64 as padding.
const LONG_TOKEN_SOURCE = '\\b(?=[A-Za-z0-9+/_-]*\\d)(?=[A-Za-z0-9+/_-]*[A-Za-z])[A-Za-z0-9+/_-]{32,}\\b';
/**
 * A template token (`{{fixture.group.path}}`, `{{gen.tag}}`, `{{gen.date:+14d}}`): the closed vocabulary a step is written in, limited to the
 * fixture outputs the catalogue lists (`{{fixture.<anything>}}` would shelter a token). It holds no data, so it is kept as it is. (`{{gen.text:...}}` carries free text and is not listed: it is read like any other text.)
 */
const TEMPLATE_TOKEN_SOURCE = '\\{\\{(?:fixture\\.(?:group\\.(?:id|name|path)|meeting\\.(?:id|date)|study\\.(?:id|title|path))|gen\\.tag|journey_run\\.tag|run\\.tag|data\\.prefix|today|gen\\.date:\\+\\d{1,3}d|gen\\.datetime:\\+\\d{1,3}d@(?:[01]\\d|2[0-3]):[0-5]\\d)\\}\\}';
/**
 * A path in text (`/groups/<id>/meetings`, `/api/trpc/groups.list?batch=1`): starts with a slash that does not belong to a word or another
 * path, and runs to a space, a quote or a closing bracket. It is scrubbed as the path of an address is, segment by segment, so an id or a
 * procedure name stays readable and a token-shaped segment does not. Found before the token rule, which would take the one long run its
 * slashes and ids make for a secret.
 */
const PATH_IN_TEXT = new RegExp('(?<![\\w/.~+%@-])\\/(?!\\/)[^\\s"\'<>)\\]]+', 'g');
/** An address or a template token (kept as they are) or a long unbroken run of letters and digits (a secret). Matches left to right, so an address wins over a token inside it. */
const ADDRESS_OR_LONG_TOKEN = new RegExp(`(${URL_IN_TEXT.source})|(${TEMPLATE_TOKEN_SOURCE})|${LONG_TOKEN_SOURCE}`, 'gi');
const LONG_RUN = new RegExp(LONG_TOKEN_SOURCE, 'gi');

/** Is this text an address `new URL` accepts? One that it does not (a bad port, a broken host) is not kept whole. */
function parsesAsAddress(address: string): boolean {
  try {
    new URL(address);
    return true;
  } catch {
    return false;
  }
}

/** Stands in for a scrubbed path while the secret rules run over the rest of the text (they would take its ids for secrets again). */
const HELD = /\u0001(\d+)\u0001/g;

/**
 * The secret patterns, for text whose addresses are already scrubbed (or that has none). `paths` false leaves paths alone (an address that did
 * not parse). The shapes that never depend on their surroundings (a Bearer or Basic credential, a JWT) go first, over the whole text, so a
 * delimiter next to one cannot hide it; paths are then scrubbed by the shape of what is in each segment and set aside, so their ids are not
 * taken for secrets again; and the name=value rule runs last, over everything, so a pair inside a segment is not missed either.
 */
function redactSecrets(text: string, paths = true): string {
  const kept: string[] = [];
  let t = text.replace(/\u0001/g, '');
  t = t.replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi, `$1 ${REDACTED}`);
  t = t.replace(/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*/g, REDACTED);
  if (paths) t = t.replace(PATH_IN_TEXT, (m) => `\u0001${String(kept.push(scrubPathText(m)) - 1)}\u0001`);
  // An address is left alone, and so is a template token; the long tokens around them are redacted. An address that does not parse is kept
  // only without its long tokens: it cannot be scrubbed as an address, so a token in it would stay.
  t = t.replace(ADDRESS_OR_LONG_TOKEN, (m, address: string | undefined, template: string | undefined) => {
    if (template !== undefined) return m;
    return address === undefined ? REDACTED : parsesAsAddress(address) ? m : address.replace(LONG_RUN, REDACTED);
  });
  t = t.replace(HELD, (m, i: string) => kept[Number(i)] ?? m);
  return t.replace(/\b(pass(?:word)?|pwd|token|secret|api[_-]?key|auth(?:orization)?|session|sid|credential)s?(["']?\s*[=:]\s*)(?!Bearer\b|Basic\b|\[redacted\])("[^"]*"|'[^']*'|[^\s,;&)}\]"']+)/gi, `$1$2${REDACTED}`);
}

/** Free text (console, page errors, check expected/actual): URLs scrubbed, credentials and long tokens redacted. */
export function redactText(text: string, maxLength = 500): string {
  const t = redactSecrets(text.replace(URL_IN_TEXT, (m) => scrubUrl(m)));
  return t.length > maxLength ? `${t.slice(0, maxLength - 1)}${ELLIPSIS}` : t;
}

// ---- observations ----------------------------------------------------------------------------

export interface RawHar { log?: { entries?: unknown } }

const obj = (v: unknown): Record<string, unknown> => (v !== null && typeof v === 'object' ? (v as Record<string, unknown>) : {});
const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);
const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);

/**
 * HAR entries to replay requests. The stored object is built field by field from the allowlist
 * (method, url, status, resource type, start time, total time): request/response headers, postData, cookies,
 * content and timings are never read.
 */
export function scrubHar(har: unknown, stepStartMs: number): ReplayRequest[] {
  const entries = obj(obj(har)['log'])['entries'];
  if (!Array.isArray(entries)) return [];
  const out: ReplayRequest[] = [];
  for (const raw of entries) {
    const e = obj(raw);
    const req = obj(e['request']);
    const res = obj(e['response']);
    const method = str(req['method']);
    const url = str(req['url']);
    if (method === undefined || url === undefined) continue;
    const rawStatus = num(res['status']);
    const status = rawStatus !== undefined && rawStatus > 0 ? rawStatus : undefined;
    const started = Date.parse(str(e['startedDateTime']) ?? '');
    const time = num(e['time']);
    const type = str(e['_resourceType']);
    out.push({
      method: method.toUpperCase().slice(0, 12),
      url: scrubUrl(url),
      ...(status !== undefined ? { status } : {}),
      ...(type !== undefined ? { type: type.toLowerCase().slice(0, 30) } : {}),
      startMs: Number.isFinite(started) ? Math.max(0, Math.round(started - stepStartMs)) : 0,
      ...(time !== undefined && time >= 0 ? { durationMs: Math.round(time) } : {}),
      failed: status === undefined || status >= 400 || e['_error'] !== undefined,
    });
  }
  return out;
}

/** Console messages: only warnings and errors are kept, text redacted. Page errors (uncaught, with stack) all kept. */
export function scrubConsole(messages: unknown, pageErrors: unknown): ReplayConsole[] {
  const out: ReplayConsole[] = [];
  if (Array.isArray(messages)) {
    for (const raw of messages) {
      const m = obj(raw);
      const type = (str(m['type']) ?? str(m['level']) ?? '').toLowerCase();
      const level = type === 'error' ? 'error' : type === 'warning' || type === 'warn' ? 'warning' : undefined;
      const text = str(m['text']);
      if (level !== undefined && text !== undefined) out.push({ level, text: redactText(text, 500) });
    }
  }
  if (Array.isArray(pageErrors)) {
    for (const raw of pageErrors) {
      const text = typeof raw === 'string' ? raw : str(obj(raw)['text']);
      if (text !== undefined) out.push({ level: 'pageerror', text: redactText(text, 1000) });
    }
  }
  return out;
}

// ---- evidence capture: info and log lines, the raw step log, and what the HAR says about the browser --------

/** A name that says its value is a secret however it is written (`accessToken`, `client_secret`, `x-api-key`): app logs print whole objects. */
const SECRET_PAIR = /([A-Za-z0-9_$-]*(?:password|passwd|secret|token|api[_-]?key|authorization|cookie|credential|session[_-]?id)[A-Za-z0-9_-]*)(["']?\s*[=:]\s*)(?!Bearer\b|Basic\b|\[redacted\])("[^"]*"|'[^']*'|[^\s,;&)}\]"']+)/gi;

function redactPairs(text: string, maxLength: number): string {
  const t = redactText(text, Number.MAX_SAFE_INTEGER).replace(SECRET_PAIR, `$1$2${REDACTED}`);
  return t.length > maxLength ? `${t.slice(0, maxLength - 1)}${ELLIPSIS}` : t;
}

/** The `info` and `log` console lines, redacted. Apart from `scrubConsole`, so no error check ever sees them. */
export function scrubConsoleInfo(messages: unknown): ReplayConsole[] {
  if (!Array.isArray(messages)) return [];
  const out: ReplayConsole[] = [];
  for (const raw of messages) {
    const m = obj(raw);
    const type = (str(m['type']) ?? str(m['level']) ?? '').toLowerCase();
    const level = type === 'info' ? 'info' : type === 'log' ? 'log' : undefined;
    const text = str(m['text']);
    if (level !== undefined && text !== undefined) out.push({ level, text: redactPairs(text, 500) });
  }
  return out;
}

const HIDDEN = '[hidden]';
const MAX_ARGS = 16;

/** An agent-browser command as the raw step log keeps it: no script source, no cookie, header, credential or storage value, and every other argument redacted. */
export function scrubCommand(args: readonly string[]): string[] {
  const [verb, sub] = args;
  if (verb === 'eval') return ['eval', `[script, ${String((args[args.length - 1] ?? '').length)} chars]`];
  const clean = (a: string): string => redactPairs(a, 200);
  if (verb === 'cookies' && sub === 'set') return ['cookies', 'set', clean(args[2] ?? ''), HIDDEN];
  if (verb === 'set' && (sub === 'headers' || sub === 'credentials')) return ['set', sub, HIDDEN];
  if (verb === 'storage' && args[2] === 'set') return ['storage', clean(sub ?? ''), 'set', clean(args[3] ?? ''), HIDDEN];
  return args.slice(0, MAX_ARGS).map((a, i) => (args[i - 1] === '--headers' || args[i - 1] === '--proxy' ? HIDDEN : clean(a)));
}

/** A step that met `guard:sensitive-field` keeps no typed text: what follows the field a command types into is hidden. */
export function hideTypedText(args: readonly string[]): string[] {
  const after = (n: number): string[] => [...args.slice(0, n), ...(args.length > n ? [HIDDEN] : [])];
  switch (args[0]) {
    case 'fill':
    case 'type':
    case 'keyboard':
      return after(2);
    case 'press':
    case 'keydown':
    case 'keyup':
      return after(1);
    case 'find': {
      const at = args.findIndex((a, i) => i > 1 && (a === 'fill' || a === 'type'));
      return at === -1 ? [...args] : after(at + 1);
    }
    default:
      return [...args];
  }
}

/** The browser behind a HAR: its name and version, agent-browser's version, and the User-Agent the page's requests carried. */
export interface BrowserClient { browser?: { name: string; version: string }; agentBrowser?: string; userAgent?: string }

/** Reads `log.browser`, `log.creator` and ONE request header, `User-Agent`. No other header is looked at or kept. */
export function harClient(har: unknown): BrowserClient | undefined {
  const log = obj(obj(har)['log']);
  const name = str(obj(log['browser'])['name']);
  const version = str(obj(log['browser'])['version']);
  const creator = obj(log['creator']);
  const agentBrowser = str(creator['name']) === 'agent-browser' ? str(creator['version']) : undefined;
  let userAgent: string | undefined;
  for (const entry of Array.isArray(log['entries']) ? log['entries'] : []) {
    const headers = obj(obj(entry)['request'])['headers'];
    const found = (Array.isArray(headers) ? headers : []).find((h) => str(obj(h)['name'])?.toLowerCase() === 'user-agent');
    userAgent = found === undefined ? undefined : str(obj(found)['value']);
    if (userAgent !== undefined) break;
  }
  const client: BrowserClient = {
    ...(name !== undefined && version !== undefined ? { browser: { name: name.slice(0, 40), version: version.slice(0, 40) } } : {}),
    ...(agentBrowser !== undefined ? { agentBrowser: agentBrowser.slice(0, 40) } : {}),
    ...(userAgent !== undefined ? { userAgent: userAgent.slice(0, 300) } : {}),
  };
  return Object.keys(client).length > 0 ? client : undefined;
}

export interface StepObservation {
  console: ReplayConsole[];
  network: ReplayRequest[];
  /** The `info` and `log` lines, apart from `console` so that conditions, guards and reviews read what they always did. */
  info?: ReplayConsole[];
  /** What the network record says about the browser. */
  client?: BrowserClient;
  /** When the watch began (epoch ms): `network[].startMs` counts from here, and the replay re-bases it to the step's start. */
  startedMs?: number;
  /** Calls the in-page request guard refused before they left the browser. They are not in `network`, which only lists what was sent. */
  blockedWrites?: BlockedWrite[];
  /**
   * The native dialogs the page raised during the step and how the dialog shim answered them, in order. Present, possibly empty, whenever
   * the browser has the shim (so "none was raised" is known); absent when it has none.
   */
  dialogs?: NativeDialogRecord[];
  /** Events other init-script parts reported through the console during the step (lane M's web-vitals and loading tracker), in order. Never stored with a replay. */
  initEvents?: InitScriptEvent[];
  /**
   * True when the network record could not be read (the HAR failed), so an empty `network` means "unknown", not "no requests".
   * The step executor acts on it and removes it; it is never stored.
   */
  networkUnavailable?: true;
}
