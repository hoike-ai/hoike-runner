import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import type { BlockedWrite } from '../core/driver.js';
import type { NativeDialogRecord } from '../control/types.js';
import { scrubbedFit } from '../map/segment.js';
import type { InitScriptEvent } from '../medium/browser/init-script-part.js';
import type { ReplayConsole, ReplayRequest } from './types.js';

/**
 * Scrubbing: allowlist, then redact. Pure, but for the segments `withSecretPathSegments` sets. Applied at write time, never at read time, so nothing sensitive is ever stored.
 * Network entries are BUILT from an allowlist of fields; headers, post data, cookies, bodies and timings detail are never
 * read into the stored object.
 */

const REDACTED = '[redacted]';
export const ELLIPSIS = '…';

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
 * The path segments whose next segment is a secret whatever it looks like, on the environment being worked on (the environment’s Settings tab): links whose
 * tokens are shorter than anything the shape rule would take for one. Lower case; a segment is matched whole.
 */
const secretAfter = new AsyncLocalStorage<ReadonlySet<string>>();

/** Runs `work`, in which everything scrubbed also hides the path segment after each of `segments`. For work on one environment. */
export function withSecretPathSegments<T>(segments: readonly string[] | undefined, work: () => T): T {
  return secretAfter.run(new Set((segments ?? []).map((s) => s.toLowerCase())), work);
}

const hidesNext = (segment: string): boolean => secretAfter.getStore()?.has(segment.toLowerCase()) === true;

/** Does this text hold a token-shaped run (a JWT,a 24-character unbroken run), whatever stands next to it? */
const hasSecretRun = (text: string): boolean => (text.match(TOKEN_RUN) ?? []).some(looksSecret);

/**
 * One path segment, scrubbed by the SHAPE of what is in it, not of the segment as a whole: a token followed by a backslash, a brace, a pipe or
 * a backtick is still a token. A UUID is an id (/groups/<uuid>/members stays readable) unless the segment before it names a credential flow
 * (/invite/<uuid>, /reset-password/<uuid>): there it is the token itself. A segment after one the environment names is a secret, whatever its shape.
 */
function scrubSegment(seg: string, previous: string | undefined): string {
  if (previous !== undefined && seg !== '' && hidesNext(previous)) return seg.replace(/^[A-Za-z0-9_\-.~+=%]+/, ELLIPSIS);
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
 * Fixed words of the product's map (`wordsOf`): path segments, the text around a parameter, and the values of a query's keys. Somebody wrote them there as the names of pages, so
 * they are kept as they are.
 */
export interface MapWords {
  segments: ReadonlySet<string>;
  /** The same segments, by the one before each: '' at the start of a path, null where it is a parameter. */
  after: ReadonlyMap<string | null, ReadonlySet<string>>;
  around: ReadonlyArray<{ start: string; end: string }>;
  values: ReadonlyMap<string, ReadonlySet<string>>;
}

/** One way to write a path: `%c3` and `%C3` are one character, and so are `%7E` and `~`. A character that means something to an address stays as it is: `%2F` is no slash. */
export const oneSpelling = (path: string): string => path.replace(/%[0-9a-f]{2}/gi, (m) => {
  const c = String.fromCharCode(parseInt(m.slice(1), 16));
  return /[A-Za-z0-9\-._~]/.test(c) ? c : m.toUpperCase();
});

// ---- What was hidden, and what is known of it ----
//
// The map's words are kept, so a text that was hidden is none of them. But the map changes, and a visit is placed again with the next one, so the address says which words those were:
// `…!` and a digest of each word the map had for that place. A word it had not yet may be what was hidden. `…*`: the place alone hid it (`withSecretPathSegments`), so it may have
// been any text. In a path, a plain `…` was something that looks secret; a value of a query may be hidden for its key or its length, so there it was anything.

const MOST_KNOWN = 100;
const MARKS = '\\*?(?:!(?:[0-9a-f]{8}){1,100})?';
const HIDDEN_TEXT = new RegExp(`^(.*${ELLIPSIS}[^${ELLIPSIS}]*?)(${MARKS})$`, 's');
const MARKED = new RegExp(`(${ELLIPSIS}[^${ELLIPSIS}/?#&]*?)${MARKS}(?=[/?#&]|$)`, 'g');
const digestOf = (word: string): string => createHash('sha256').update(word).digest('hex').slice(0, 8);

/** A segment or a value something was hidden in: its text without the marks, and the marks. */
export interface Hidden { text: string; marks: string }
export function hiddenIn(s: string): Hidden | undefined {
  const m = s.includes(ELLIPSIS) ? HIDDEN_TEXT.exec(s) : null;
  return m === null ? undefined : { text: m[1]!, marks: m[2]! };
}
/** A value of a query that was hidden. It is hidden whole or not at all. */
export const hiddenValue = (v: string): Hidden | undefined => { const h = hiddenIn(v); return h?.text === ELLIPSIS ? h : undefined; };

const isKnown = (h: Hidden, word: string): boolean => {
  const digests = h.marks.slice(h.marks.indexOf('!') + 1);
  const d = h.marks.includes('!') ? digestOf(word) : '';
  for (let i = 0; d !== '' && i < digests.length; i += 8) if (digests.startsWith(d, i)) return true;
  return false;
};
/** The marks for a text that was hidden and is none of `words`. Too many to say: none is said, and it may be any of them. */
const marksOf = (anything: boolean, words: ReadonlySet<string>): string =>
  `${anything ? '*' : ''}${words.size > 0 && words.size <= MOST_KNOWN ? `!${[...words].map(digestOf).sort().join('')}` : ''}`;

/** Whether scrubbing would hide this text at all, there: by its look or by its place. */
const isHidden = (word: string, previous: string): boolean => scrubSegment(word, previous) !== word;

/** Whether a segment that was hidden, after `previous`, may have been this word of a map. */
export const segmentMayBe = (h: Hidden, word: string, previous: string): boolean =>
  (h.marks.startsWith('*') || isHidden(word, previous)) && scrubbedFit(h.text.split(ELLIPSIS), { words: new Set([word]) }) !== 'no' && !isKnown(h, word);
/** Whether a value that was hidden may have been this one. */
export const valueMayBe = (h: Hidden, value: string): boolean => !isKnown(h, value);

/** An address as a person reads it: `…` where something was hidden, and nothing more. */
export const withoutMarks = (address: string): string => address.replace(MARKED, '$1');

/** The longest address of a visit: the contract and the database take no longer one. */
export const MAX_ADDRESS = 2000;

/** How an address ends whose query or route had to be left out, or a part of its path. No screen is known to show it (`place`). */
export const CUT_SHORT = '#…';

/**
 * One path segment, scrubbed, but for the map's words. Beside a parameter only the fixed text is known to be no secret. Together they looked like one, so what stands for the
 * parameter goes too, unless it is a short number that would be kept alone.
 */
function scrubMapped(seg: string, previous: string | undefined, words: MapWords | undefined): string {
  if (words?.segments.has(oneSpelling(seg)) === true) return seg;
  // What was hidden before stays as it is, with what was known of it then.
  const before = hiddenIn(seg);
  const text = before?.text ?? seg;
  let out = scrubSegment(text, previous);
  const beside = out === text ? undefined : words?.around.find((w) => text.length > w.start.length + w.end.length && text.startsWith(w.start) && text.endsWith(w.end));
  if (beside !== undefined) {
    const middle = text.slice(beside.start.length, text.length - beside.end.length);
    out = `${beside.start}${/^\d{1,12}$/.test(middle) ? scrubSegment(middle, previous) : ELLIPSIS}${beside.end}`;
  }
  if (before !== undefined) return `${out}${before.marks}`;
  if (out === seg) return seg;
  const anything = previous !== undefined && hidesNext(previous);
  const hidden: Hidden = { text: out, marks: anything ? '*' : '' };
  const place = [words?.after.get(oneSpelling(previous ?? '')), words?.after.get(null)].flatMap((w) => [...(w ?? [])]);
  return `${out}${marksOf(anything, new Set(place.filter((w) => segmentMayBe(hidden, w, previous ?? ''))))}`;
}

/**
 * The address of a visit, safe to store: scrubbed as `scrubUrl` does, but a fragment that is a route (`#/groups/7`, `#!/groups/7`) is kept, its path and query scrubbed the same
 * way. Any other fragment is dropped. Scrubbing it twice changes nothing, so an address is placed the same whichever side scrubbed it. One that is too long loses values of its
 * query, as if they had been scrubbed, and keeps every key and its route. If that isn't enough, it ends in `CUT_SHORT`.
 */
export function scrubAddress(raw: string, words?: MapWords): string {
  let u: URL;
  try { u = new URL(raw); } catch { return scrubUrl(raw, MAX_ADDRESS); }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return scrubUrl(raw, MAX_ADDRESS);
  const tidy = (s: string): string => s.replaceAll(encodeURIComponent(ELLIPSIS), ELLIPSIS);
  const scrubbed = (from: URL) => {
    const segs = tidy(from.pathname).split('/');
    return {
      path: segs.map((seg, i) => scrubMapped(seg, i > 0 ? segs[i - 1] : undefined, words)).join('/'),
      query: [...from.searchParams.entries()].map(([k, v]) => {
        const fixed = words?.values.get(k)?.has(v) === true;
        const before = hiddenValue(v);
        const hidden = before !== undefined ? v : `${ELLIPSIS}${marksOf(false, words?.values.get(k) ?? new Set())}`;
        return { key: tidy(encode(k)), value: before !== undefined || (!fixed && v !== '' && secretValue(k, v)) ? hidden : tidy(encode(v)), hidden, fixed };
      }),
    };
  };
  const route = /^#!?(\/.*)$/s.exec(u.hash)?.[1];
  const page = scrubbed(u);
  const after = route !== undefined ? scrubbed(new URL(`http://route.invalid${route}`)) : undefined;
  const written = ({ path, query }: ReturnType<typeof scrubbed>): string => `${path}${query.length > 0 ? `?${query.map((q) => (q.value === '' ? q.key : `${q.key}=${q.value}`)).join('&')}` : ''}`;
  const whole = (): string => `${u.origin}${written(page)}${after !== undefined ? `#${written(after)}` : ''}`;
  const out = whole();
  if (out.length <= MAX_ADDRESS) return u.hash === encodeURI(CUT_SHORT) ? cutShort(u.origin, page.path) : out;

  let over = out.length - MAX_ADDRESS;
  // First the values, and what is known of them only when that isn't enough.
  for (const to of [(q: { hidden: string }) => q.hidden, () => ELLIPSIS]) {
    for (const q of [...page.query, ...(after?.query ?? [])].filter((x) => !x.fixed && x.value.length > to(x).length).sort((a, b) => b.value.length - a.value.length)) {
      if (over <= 0) break;
      over -= q.value.length - to(q).length;
      q.value = to(q);
    }
  }
  return over <= 0 ? whole() : cutShort(u.origin, page.path);
}

/** As many whole segments of the path as there is room for: a part of one could be another page's name. */
function cutShort(origin: string, path: string): string {
  const room = MAX_ADDRESS - origin.length - CUT_SHORT.length;
  return `${origin}${path.length <= room ? path : path.slice(0, Math.max(1, path.lastIndexOf('/', room)))}${CUT_SHORT}`;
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
 * A template token (`{{gen.tag}}`, `{{gen.date:+14d}}`): the closed vocabulary a step is written in. It holds no data, so it is kept as it is.
 * (`{{gen.text:...}}` carries free text and is not listed: it is read like any other text.)
 */
const TEMPLATE_TOKEN_SOURCE = '\\{\\{(?:gen\\.tag|journey_run\\.tag|run\\.tag|data\\.prefix|today|gen\\.date:\\+\\d{1,3}d|gen\\.datetime:\\+\\d{1,3}d@(?:[01]\\d|2[0-3]):[0-5]\\d)\\}\\}';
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

/**
 * A name that says its value is a secret, then the value: a telling word anywhere in the name (`accessToken`, `client_secret`, `x-api-key`), or a
 * short one that is the whole word (`pwd`, `sid`). Apps print whole objects, so the name may be quoted.
 */
const SECRET_PAIR = /((?<![A-Za-z0-9_$-])[A-Za-z0-9_$-]*(?:password|passwd|secret|token|api[_-]?key|authorization|cookie|credential|session[_-]?id)[A-Za-z0-9_-]*|\b(?:pass|pwd|auth|session|sid)s?)(["']?\s*[=:]\s*)(?!Bearer\b|Basic\b|\[redacted\])("[^"]*"|'[^']*'|[^\s,;&)}\]"']+)/gi;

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
  return t.replace(SECRET_PAIR, `$1$2${REDACTED}`);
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

/** The `info` and `log` console lines, redacted. Apart from `scrubConsole`, so no error check ever sees them. */
export function scrubConsoleInfo(messages: unknown): ReplayConsole[] {
  if (!Array.isArray(messages)) return [];
  const out: ReplayConsole[] = [];
  for (const raw of messages) {
    const m = obj(raw);
    const type = (str(m['type']) ?? str(m['level']) ?? '').toLowerCase();
    const level = type === 'info' ? 'info' : type === 'log' ? 'log' : undefined;
    const text = str(m['text']);
    if (level !== undefined && text !== undefined) out.push({ level, text: redactText(text, 500) });
  }
  return out;
}

const HIDDEN = '[hidden]';
const MAX_ARGS = 16;

/** An agent-browser command as the raw step log keeps it: no script source, no cookie, header, credential or storage value, and every other argument redacted. */
export function scrubCommand(args: readonly string[]): string[] {
  const [verb, sub] = args;
  if (verb === 'eval') return ['eval', `[script, ${String((args[args.length - 1] ?? '').length)} chars]`];
  const clean = (a: string): string => redactText(a, 200);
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
  /** GraphQL calls with queries only, which the guard let through (`known-reads.ts`). They are in `network` too. Never stored. */
  knownReads?: Array<{ method: string; path: string }>;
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
  /** What a read-only browser could not keep from happening, in plain words. The step executor fails the step for it and removes it; it is never stored. */
  guardGaps?: string[];
}
