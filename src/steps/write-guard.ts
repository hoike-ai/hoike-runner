import type { ClassifiedRequest, WritePolicy } from '../core/write-policy.js';
import type { WriteMode } from '../control/types.js';
import type { Violation } from './guards.js';
import type { StepObservation } from '../replay/scrub.js';
import { ELLIPSIS, scrubUrl } from '../replay/scrub.js';
import type { ReplayRequest } from '../replay/types.js';
import { mayBeKnownRead } from '../medium/browser/known-reads.js';
import { providerSiteWords } from '../contract/sign-in-calls.js';
import { READ_ONLY, SOCKET } from '../medium/browser/request-guard.js';
import { pathOfUrl, plain } from './util.js';

// Detecting and judging the writes a step made. Hoʻike sees no request or response bodies, so
// writes are found after the fact from the step's observation and classified by the adapter's WritePolicy. A write is
// never ignored: it fails the step, or under the rollback flag it is recorded.

/** The rollback levers. Defaults are the strict ones. */
export interface StepFlags {
  /** `HOIKE_NO_CHANGE_GUARD=off` turns the no-change guard off. */
  noChangeGuard: 'on' | 'off';
  /** `HOIKE_UNSCOPED_WRITES=warn` records an unscoped write as not-applicable instead of failing the step. */
  unscopedWrites: 'fail' | 'warn';
}

export function flagsFromEnv(env: Record<string, string | undefined> = process.env): StepFlags {
  return {
    noChangeGuard: env['HOIKE_NO_CHANGE_GUARD'] === 'off' ? 'off' : 'on',
    unscopedWrites: env['HOIKE_UNSCOPED_WRITES'] === 'warn' ? 'warn' : 'fail',
  };
}

/** A tRPC call's procedure names (`/api/trpc/groups.create,meetings.list` -> `groups.create,meetings.list`), when the path is one. */
export function trpcOperation(path: string): string | undefined {
  const m = /\/trpc\/([^/?]+)/.exec(path);
  return m ? decodeURIComponent(m[1]!) : undefined;
}

export interface ClassifiedWrites {
  writes: ClassifiedRequest[];
  /** Why each not-allowed write was refused, in the same order as the `not-allowed` entries of `writes`. */
  whyNot: string[];
  /** The paths of the live connections (WebSocket) the browser did not open, because it is read-only. Each is said as a warning: opening one changes nothing by itself. */
  sockets?: string[];
}

/**
 * The writes in a step's observation. Without a policy nothing can be classified, so nothing is a write (a fixture
 * driver has no network; a live adapter without a policy has no write guard until it declares one).
 */
export function classifyWrites(observation: StepObservation | undefined, mode: WriteMode, policy: WritePolicy | undefined, page?: { before: string; after: string }): ClassifiedWrites {
  const writes: ClassifiedRequest[] = [];
  const whyNot: string[] = [];
  if (!observation || !policy) return { writes, whyNot };
  const openedAt = pageOpenedAt(observation.network, page);
  // The GraphQL calls that the guard let through, one call for each report. A page could write such a line itself, so the call's own address must agree.
  const reads = mode === 'none' ? [...(observation.knownReads ?? [])] : [];
  const isKnownRead = (method: string, path: string): boolean => {
    const i = reads.findIndex((k) => k.method === method.toUpperCase() && scrubUrl(k.path) === path.split('?')[0] && mayBeKnownRead(k.method, k.path));
    if (i >= 0) reads.splice(i, 1);
    return i >= 0;
  };
  for (const r of observation.network) {
    let cls;
    try {
      cls = policy.classify(r.method, r.url);
    } catch {
      continue;
    }
    if (cls !== 'write') continue;
    const path = scrubUrl(pathOfUrl(r.url));
    if (isKnownRead(r.method, path)) continue;
    const operation = trpcOperation(path);
    let klass: ClassifiedRequest['class'] = 'unscoped';
    if (mode === 'scoped') {
      const allowed = policy.allowed({ method: r.method.toUpperCase(), path, ...(operation !== undefined ? { operation } : {}) });
      klass = allowed.ok ? 'in-scope' : 'not-allowed';
      if (!allowed.ok) whyNot.push(allowed.why);
    }
    const blocked = r.status === undefined && isBlockedRoute(policy.blockedRoutes, path);
    const onOpen = openedAt !== undefined && r.startMs >= openedAt;
    writes.push({ method: r.method.toUpperCase(), path, ...(r.status !== undefined ? { status: r.status } : {}), class: klass, ...(operation !== undefined ? { operation } : {}), ...(blocked ? { blocked: true } : {}), ...(onOpen ? { onOpen: true as const } : {}) });
  }
  // What the in-page guard refused never reached the network, so the HAR does not list it: the driver reports it. It is a write the
  // step TRIED to make, judged like any other (a scoped one outside the allowlist is not-allowed), and marked blocked: it was never sent.
  const sockets = new Set<string>();
  for (const b of observation.blockedWrites ?? []) {
    const path = scrubUrl(b.path);
    if (b.method === SOCKET) { sockets.add(path); continue; }
    const operation = trpcOperation(path);
    let klass: ClassifiedRequest['class'] = 'unscoped';
    if (mode === 'scoped') {
      const allowed = policy.allowed({ method: b.method.toUpperCase(), path, ...(operation !== undefined ? { operation } : {}) });
      klass = allowed.ok ? 'in-scope' : 'not-allowed';
    }
    writes.push({ method: b.method.toUpperCase(), path, class: klass, ...(operation !== undefined ? { operation } : {}), blocked: true, why: b.why, ...(b.site !== undefined ? { site: b.site } : {}), ...(b.reason === 'denied' ? { denied: true as const } : {}), ...(b.onOpen === true ? { onOpen: true as const } : {}) });
  }
  return { writes, whyNot, ...(sockets.size > 0 ? { sockets: [...sockets] } : {}) };
}

/**
 * For a browser with no in-page guard: when, in the step's own clock, the page the step ended on was opened, or undefined when this step did not open one. A step
 * opened a page when its address moved to another path, and the request that opened it is a GET for that path (a document, or the route fetch a Next.js app makes with
 * `_rsc`) that began before the write. A write that came after that request was made by the page, not by the action: a click that creates something sends its call first
 * and moves on after. A write on a page the step stayed on, or one that came before the opening request, is never called a write on open.
 */
export function pageOpenedAt(network: readonly ReplayRequest[], page: { before: string; after: string } | undefined): number | undefined {
  if (page === undefined) return undefined;
  const pathOf = (u: string): string => { try { return new URL(u, 'http://x.invalid').pathname.replace(/\/+$/, '') || '/'; } catch { return u; } };
  const after = pathOf(page.after);
  if (pathOf(page.before) === after) return undefined;
  const opener = network.find((r) => r.method === 'GET' && pathOf(r.url) === after && (r.type === 'document' || r.url.includes('_rsc=')));
  return opener?.startMs;
}

/** Is this origin-relative path one the policy blocks (a prefix glob such as `/api/billing*`, or an exact path)? Hoʻike aborts those requests itself. */
export function isBlockedRoute(globs: readonly string[], path: string): boolean {
  const p = path.split('?')[0]!;
  return globs.some((g) => g.startsWith('/') && (g.endsWith('*') ? p.startsWith(g.slice(0, -1)) : p === g));
}

const OPEN_NOTE = '; the page made this call when it opened, before any action on it';
const show = (w: ClassifiedRequest): string => `${w.method} ${w.site ?? ''}${w.path}${w.status !== undefined ? ` ${String(w.status)}` : w.why !== undefined ? `: blocked by Hoʻike before it left the browser, never sent (${w.why})` : w.blocked === true ? ': blocked by Hoʻike (billing or outbound mail), never sent' : ': no response'}${w.onOpen === true ? OPEN_NOTE : ''}`;

/** What the write guards found in one step. Each is a violation the step's guard modes then judge (fail, warn or ignore). */
export interface WriteViolations {
  /** A call on the deny list that the in-page guard stopped (`guard:denied-write`). It is judged only here, not again as a failed or unscoped write. */
  denied?: Violation;
  unscoped?: Violation;
  notAllowed?: Violation;
  /** A write the app answered with 400 or more. */
  failed?: Violation;
  /**
   * A write that got no response at all: aborted (a click that navigates cancels what the page was still sending), cancelled, or a
   * network error. It says nothing about whether the app accepted it, so it is a warning unless the step is strict.
   */
  noResponse?: Violation;
}

/** A call as the setting takes it: `POST /api/books/:id/search`. A segment that was scrubbed is one that changes. Undefined for one that was cut short. */
const asSetting = (w: ClassifiedRequest): string | undefined => {
  const path = w.path.split('?')[0]!;
  return path.length >= 300 ? undefined : `${w.method} ${path.split('/').map((s) => (s.includes(ELLIPSIS) || s.includes(encodeURIComponent(ELLIPSIS)) || plain(s) !== s ? ':id' : s)).join('/')}`;
};

/** Hoʻike never guesses that a POST only reads: a person says so, once for the product. Not said of a call that was refused for another reason than that the browser only reads. Kept short: the stored result keeps 300 characters of a check's `actual`. */
function readCallHint(writes: ClassifiedRequest[]): string {
  const calls = [...new Set(writes.filter((x) => x.method === 'POST' && x.blocked === true && x.why === READ_ONLY && x.site === undefined).flatMap((x) => asSetting(x) ?? []))].slice(0, 5);
  if (calls.length === 0) return '';
  return `. If ${calls.length === 1 ? 'it only reads' : 'they only read'}, an Admin adds ${calls.map((c) => `\`${c}\``).join(' and ')} in Settings › Product › Calls that only read (on Hoʻike’s runner, verify the domain too)`;
}

/** A call to a site that may be the sign-in provider's: said before anything else, since then none of the rest holds, and a stored result keeps only the start. */
const siteHint = (writes: ClassifiedRequest[]): string => providerSiteWords(writes.flatMap((x) => (x.blocked === true ? x.site ?? [] : [])));

/** What a step says of a live connection the browser did not open, or undefined. The list a person keeps has no line for a socket, so a line with its path stands for it. */
export function socketWarning(paths: readonly string[] | undefined): string | undefined {
  if (paths === undefined || paths.length === 0) return undefined;
  const lines = paths.slice(0, 5).flatMap((path) => asSetting({ method: 'POST', path, class: 'unscoped' }) ?? []);
  return plain(`the page asked for ${paths.length === 1 ? 'a live connection (WebSocket)' : 'live connections (WebSocket)'} to ${paths.slice(0, 5).join(', ')}, and a read-only browser opens none${lines.length > 0 ? `. If the page needs ${paths.length === 1 ? 'it and it only reads' : 'them and they only read'}, an Admin adds ${lines.map((l) => `\`${l}\``).join(' and ')} in Settings › Product › Calls that only read` : ''}`, 400);
}

/** A page may create something by being opened, so what it sent by itself is refused too. Where the page is fine without it, the step can say so. */
const byItselfHint = (writes: ClassifiedRequest[]): string => (writes.every((x) => x.blocked === true && x.onOpen === true)
  ? '. If the page works without this call, add guards: {"failed-request": "warn", "unscoped-write": "warn"} to the step: the call stays blocked, and the step goes on' : '');

export function writeViolations(w: ClassifiedWrites): WriteViolations {
  const out: WriteViolations = {};
  const denied = w.writes.filter((x) => x.denied === true);
  if (denied.length > 0) {
    const list = plain(denied.map(show).join('; '));
    out.denied = {
      label: 'No call on the deny list is made', expected: 'no call that emails people or pays for a model, unless this step is allowed to', actual: list,
      warning: `a call on the deny list was stopped before it left the browser: ${list}`,
    };
  }
  w = { ...w, writes: w.writes.filter((x) => x.denied !== true) };
  const unscoped = w.writes.filter((x) => x.class === 'unscoped');
  if (unscoped.length > 0) {
    const list = plain(unscoped.map(show).join('; '));
    out.unscoped = { label: 'This step made no write request', expected: 'no write request (writes is none)', actual: `${siteHint(unscoped)}${list}${readCallHint(unscoped)}${byItselfHint(unscoped)}`, warning: `write request in a read-only step: ${list}` };
  }
  const notAllowed = w.writes.filter((x) => x.class === 'not-allowed');
  if (notAllowed.length > 0) {
    const list = plain(`${notAllowed.map(show).join('; ')}${w.whyNot.length > 0 ? ` (${w.whyNot.join('; ')})` : ''}`);
    out.notAllowed = {
      label: 'Every write request is one this journey is allowed to make', expected: 'writes on the adapter allowlist', actual: list,
      warning: `write outside the allowlist: ${list}`,
    };
  }
  // A write Hoʻike blocked is not a page change cancelling a request: it fails like a 4xx, whatever strict says.
  const failed = w.writes.filter((x) => (x.status !== undefined && x.status >= 400) || x.blocked === true);
  if (failed.length > 0) {
    const list = plain(failed.map(show).join('; '));
    // For a write the app answered with 400 or more, names the guard and how to turn it off, for a step that means to get a 401 or 423
    // (a lockout, a refused password). A write Hoʻike blocked was never answered, so the hint does not apply and the message stays as it was.
    const answered = failed.some((x) => x.status !== undefined && x.status >= 400);
    out.failed = {
      label: 'Every write request succeeded', expected: 'a status below 400',
      actual: answered ? `${list}. This is the failed-request guard. If the step means to get this answer (a lockout, a refused password), add allow: ["failed-request"] to the step`
        : `${siteHint(failed)}${list}${readCallHint(failed)}${byItselfHint(failed)}`,
      warning: `write request failed: ${list}`,
    };
  }
  const none = w.writes.filter((x) => x.status === undefined && x.blocked !== true);
  if (none.length > 0) {
    const list = plain(none.map(show).join('; '));
    out.noResponse = {
      label: 'Every write request got a response', expected: 'a response from the app',
      actual: `${list} (aborted or cancelled, for example by a page change)`,
      warning: `write request got no response (aborted or cancelled, for example by a page change): ${list}. A warning, not a failure; guards.strict fails a step on it`,
    };
  }
  return out;
}

/**
 * What the `failed-request` guard judges: a write answered with 400 or more fails the step (guard mode `on`); a write with no response
 * is a warning unless the step is `strict`. The finding says which it is.
 */
export function failedRequestViolation(v: WriteViolations, strict: boolean): Violation | undefined {
  const { failed, noResponse } = v;
  if (failed === undefined && noResponse === undefined) return undefined;
  if (noResponse === undefined) return failed;
  const silent = strict ? { ...noResponse, actual: `${noResponse.actual}; guards.strict is set, so it fails the step` } : { ...noResponse, warnOnly: true };
  if (failed === undefined) return silent;
  return {
    label: failed.label, expected: failed.expected, actual: `${failed.actual}; ${noResponse.actual}`,
    warning: `${failed.warning ?? failed.actual}; ${noResponse.warning ?? noResponse.actual}`,
  };
}
