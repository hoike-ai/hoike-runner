import type { BlockedWrite, RequestGuardSpec } from '../../core/driver.js';
import type { InitScriptEvent, InitScriptPart } from './init-script-part.js';

// The in-page request guard: a read-only browser is made unable to write, not only checked after each step.
//
// agent-browser 0.27.0 can abort a request by its URL (`network route`), but it cannot tell a POST from a GET, and a tRPC query and a mutation
// share one URL. So the guard is a small script that runs before any page script in every document (`addinitscript`) and in the current one
// (`eval`). It replaces the page's `fetch`, `XMLHttpRequest.send`, `navigator.sendBeacon` and form submit, and judges each call to the app's own
// origin BEFORE it leaves the browser:
//   - `blockUnsafe`: any POST, PUT, PATCH or DELETE to the app's /api/ is refused (a read-only browser); with `blockEveryPath`, to any path;
//   - a denied tRPC procedure (any procedure of a batch counts) or a denied path is refused, unless a step allows it (`allow(true)`).
// A refused call fails inside the page as a network error, never reaches the app, and is reported through the console as one `[hoike-blocked]`
// line, which the driver reads with the rest of the step's console and takes out of it (it is Hoʻike's, not the app's).
//
// Every read-only browser gets it, whatever its role (a page that writes when it opens is refused in the page, and the
// refusal says it happened on open), and an identity provider's hosted page (`identityOrigins`) is judged strictly: every unsafe request to ANY origin and
// every form submit from that page is refused, so a sign-in page can be read and typed into but never sent.
//
// The guard cannot be changed from the page: its settings are frozen, `__hoikeGuard` is a frozen, non-configurable property, and running the script again in a
// document that has it only ANSWERS whether the installed settings are the ones asked for (`updated`: yes; `differs`: no, and they stay). A page that wants its identity
// guard off, or its read-only guard off, finds nothing to assign to.
//
// It also says what it lets through, for a run that lists its writes, because agent-browser's network log has two holes. It attaches to a new tab after that tab's first request
// has gone, so a form that posts into a new tab is REPORTED through the console. And once a new tab is open it no longer hears the tab before, so each document KEEPS a list of the
// writes it made (`sent()`), which the driver reads tab by tab (`readNetwork({ everyTab: true })`).
//
// What it is: prevention for the app's own UI. What it is not: a wall. A `script` or `raw` step can still run any script, which is what those
// steps are for, and the HAR-based write guards stay as the backstop that sees whatever the page really sent.

/** U+2028 and U+2029 end a line in script source, so they are written out in the settings. */
const LS = new RegExp(String.fromCharCode(0x2028), 'g');
const PS = new RegExp(String.fromCharCode(0x2029), 'g');

/** The console marker the guard reports through. */
export const BLOCKED_MARKER = '[hoike-blocked] ';

// A read-only browser and its sign-in: signing in is itself a POST to the app. So a browser that signs in by a recipe is given a KEY, made new for that one browser
// and held by the runner alone. `signIn(key)` lets the document it runs in write, that one document and no later one: it lifts the read-only rule, and the identity page's rule on a
// page the recipe names. The deny list stays. The key is inside the guard's own function, where no script of a page can read it, and it is not in the settings a page can see. The runner uses it only while the
// recipe runs, then leaves the last document that had it, and checks the guard of a new one (`session/sign-in.ts`).

/** The script that installs the guard (and updates its settings when it is already there). Returns `'installed'` or `'updated'`. */
export function requestGuardScript(spec: RequestGuardSpec, signInKey?: string): string {
  // JSON that is safe inside script source: no U+2028/9, and no `</script`-style surprises (it is evaluated, never put in HTML).
  const cfg = JSON.stringify({
    origins: spec.origins,
    blockUnsafe: spec.blockUnsafe,
    allowUnsafePaths: spec.allowUnsafePaths,
    deniedProcedures: spec.deniedProcedures,
    deniedPaths: spec.deniedPaths,
    identityOrigins: spec.identityOrigins ?? [],
    ...(spec.blockEveryPath === true ? { blockEveryPath: true } : {}),
  }).replace(LS, String.raw`\u2028`).replace(PS, String.raw`\u2029`);
  return `(function () {
  var cfg = ${cfg};
  var w = window;
  // Installed already (by the init script): this run only says whether it is what was asked for. It changes nothing: the installed settings are frozen.
  if (w.__hoikeGuard) return JSON.stringify(w.__hoikeGuard.cfg) === JSON.stringify(cfg) ? 'updated' : 'differs';
  function freeze(o) { if (o && typeof o === 'object') { var ks = Object.keys(o); for (var q = 0; q < ks.length; q++) freeze(o[ks[q]]); Object.freeze(o); } return o; }
  freeze(cfg);
  var SAFE = { GET: 1, HEAD: 1, OPTIONS: 1 };
  var state = { allowed: false, acted: false, signingIn: false };
  var signInKey = ${JSON.stringify(signInKey ?? null)};
  var NO_WRITE_ON_IDENTITY = 'identity provider pages are read-only';
  // A form is refused on an identity page whatever its method: a GET form would put what was typed (an email address) in the address. The report says it was a form, so
  // a refused GET is not mistaken for a plain GET (which is never refused: reads are the page itself).
  var NO_SUBMIT_ON_IDENTITY = 'a form on an identity provider page is never submitted';
  function rx(list) { var out = []; for (var i = 0; i < list.length; i++) { try { out.push(new RegExp(list[i].pattern !== undefined ? list[i].pattern : list[i])); } catch (e) { /* a bad pattern blocks nothing */ } } return out; }
  function parse(url) { try { return new URL(String(url), w.location.href); } catch (e) { return null; } }
  function decode(s) { try { return decodeURIComponent(s); } catch (e) { return s; } }
  // An identity provider's hosted page (the document's own origin is on the list) is judged strictly: nothing unsafe leaves it, to any origin.
  function strictHere() {
    var here = w.location && w.location.origin;
    return !!(!state.signingIn && here && cfg.identityOrigins && cfg.identityOrigins.indexOf(here) >= 0);
  }
  function judge(method, url) {
    var c = cfg;
    var m = String(method || 'GET').toUpperCase();
    if (strictHere()) return SAFE[m] ? null : { reason: 'read-only', why: NO_WRITE_ON_IDENTITY };
    var u = parse(url);
    if (!u || c.origins.indexOf(u.origin) < 0) return null;
    var path = u.pathname;
    if (!state.allowed) {
      var procs = path.indexOf('/api/trpc/') === 0 ? decode(path.slice(10)).split(',') : [];
      for (var i = 0; i < c.deniedProcedures.length; i++) {
        if (procs.indexOf(c.deniedProcedures[i].proc) >= 0) return { reason: 'denied', why: c.deniedProcedures[i].why, op: c.deniedProcedures[i].proc };
      }
      for (var j = 0; j < c.deniedPaths.length; j++) {
        var re = rx([c.deniedPaths[j]])[0];
        if (re && re.test(path)) return { reason: 'denied', why: c.deniedPaths[j].why };
      }
    }
    if (c.blockUnsafe && !state.signingIn && !SAFE[m] && (c.blockEveryPath || path === '/api' || path.indexOf('/api/') === 0)) {
      var allow = rx(c.allowUnsafePaths);
      for (var k = 0; k < allow.length; k++) if (allow[k].test(path)) return null;
      return { reason: 'read-only', why: 'this browser is read-only' };
    }
    return null;
  }
  function report(method, url, v) {
    var u = parse(url);
    var line = { m: String(method || 'GET').toUpperCase(), p: u ? u.pathname : String(url), r: v.reason, w: v.why };
    if (!state.acted) line.o = 1; // the page had not been acted on since it opened (or since its last route change): a write on open
    try { console.error(${JSON.stringify(BLOCKED_MARKER)} + JSON.stringify(line)); } catch (e) { /* nothing to report to */ }
  }
  var sentTag = Math.random().toString(36).slice(2);
  var sentCount = 0;
  var made = [];
  function writeOf(method, url) {
    var m = String(method || 'GET').toUpperCase();
    var u = SAFE[m] ? null : parse(url);
    if (!u || (u.protocol !== 'http:' && u.protocol !== 'https:')) return null;
    return { s: sentTag + '-' + (++sentCount), m: m, u: u.origin + u.pathname, t: Date.now() };
  }
  function add(l) { made.push(l); if (made.length > 500) made.shift(); }
  function keep(method, url) { var l = writeOf(method, url); if (l) add(l); }
  function opensTab(target) {
    var t = String(target || '');
    if (!t || /^_(self|parent|top)$/i.test(t)) return false;
    var frames = w.document.getElementsByTagName ? w.document.getElementsByTagName('iframe') : [];
    for (var i = 0; i < frames.length; i++) if (frames[i].name === t) return false;
    return true;
  }
  function baseTarget() { var b = w.document.querySelector ? w.document.querySelector('base[target]') : null; return b ? b.getAttribute('target') : ''; }
  /**
   * A form was let through. It is said at once: a moment later agent-browser is on the new tab, and no longer hears this one. ev: its submit event, which a later listener of the
   * page may still cancel. Then no tab opens, and the report is taken back.
   */
  function sent(method, action, target, ev) {
    if (String(method).toUpperCase() !== 'POST') return;
    if (!opensTab(target || baseTarget())) {
      if (ev) setTimeout(function () { if (!ev.defaultPrevented) keep(method, action); }, 0); else keep(method, action);
      return;
    }
    var line = writeOf(method, action);
    if (!line) return;
    function say(l) { try { console.error(${JSON.stringify(BLOCKED_MARKER)} + JSON.stringify(l)); } catch (e) { /* nothing to report to */ } }
    say(line);
    add(line); // and in the list, for a form sent while nobody reads the console
    if (ev) setTimeout(function () { if (ev.defaultPrevented) { say({ x: line.s }); made = made.filter(function (l) { return l !== line; }); } }, 0);
  }
  var realFetch = w.fetch;
  if (typeof realFetch === 'function') {
    w.fetch = function (input, init) {
      var isReq = typeof Request !== 'undefined' && input instanceof Request;
      var method = (init && init.method) || (isReq ? input.method : 'GET');
      var url = isReq ? input.url : (input && input.url) || input;
      var v = judge(method, url);
      if (v) { report(method, url, v); return Promise.reject(new TypeError('Hoike blocked this request: ' + v.why)); }
      keep(method, url);
      return realFetch.apply(this, arguments);
    };
  }
  var X = w.XMLHttpRequest && w.XMLHttpRequest.prototype;
  if (X) {
    var realOpen = X.open;
    var realSend = X.send;
    X.open = function (method, url) { this.__hoikeReq = { m: method, u: url }; return realOpen.apply(this, arguments); };
    X.send = function () {
      var r = this.__hoikeReq;
      var v = r ? judge(r.m, r.u) : null;
      if (v) {
        report(r.m, r.u, v);
        var self = this;
        setTimeout(function () { try { var e = new ProgressEvent('error'); if (typeof self.onerror === 'function') self.onerror(e); self.dispatchEvent(e); } catch (x) { /* a page that cannot take the event just never hears back */ } }, 0);
        return;
      }
      if (r) keep(r.m, r.u);
      return realSend.apply(this, arguments);
    };
  }
  var nav = w.navigator;
  if (nav && typeof nav.sendBeacon === 'function') {
    var realBeacon = nav.sendBeacon;
    nav.sendBeacon = function (url) {
      var v = judge('POST', url);
      if (v) { report('POST', url, v); return false; }
      keep('POST', url);
      return realBeacon.apply(this, arguments);
    };
  }
  // A form's action and method are read from the prototype's own getters: a control NAMED action or method (<input name="action">) shadows f.action and f.method, and the
  // form would then post to a path the guard never judged. Where there is no getter (a test's fake form) the property is read as it is.
  var FP = w.HTMLFormElement && w.HTMLFormElement.prototype;
  function formValue(f, name) {
    try {
      var d = FP ? Object.getOwnPropertyDescriptor(FP, name) : null;
      if (d && typeof d.get === 'function') { var v = d.get.call(f); if (v !== undefined && v !== null) return v; }
    } catch (e) { /* the property is read as it is */ }
    return f[name];
  }
  w.document.addEventListener('submit', function (ev) {
    var f = ev.target;
    if (!f || !f.tagName || String(f.tagName).toUpperCase() !== 'FORM') return;
    var sub = ev.submitter && ev.submitter.getAttribute ? ev.submitter : null;
    var method = (sub && sub.getAttribute('formmethod')) || formValue(f, 'method') || 'GET';
    var action = (sub && sub.getAttribute('formaction')) || formValue(f, 'action') || w.location.href;
    // An identity provider's page never submits anything, a GET form included: the person types, Hoike reads.
    var v = strictHere() ? { reason: 'read-only', why: NO_SUBMIT_ON_IDENTITY } : judge(method, action);
    if (v) { ev.preventDefault(); ev.stopImmediatePropagation(); report(method, action, v); return; }
    sent(method, action, (sub && sub.getAttribute('formtarget')) || formValue(f, 'target'), ev);
  }, true);
  // form.submit() called by a script raises no submit event, so a page that posts a form when it opens is judged here too.
  if (FP && typeof FP.submit === 'function') {
    var realFormSubmit = FP.submit;
    FP.submit = function () {
      var method = formValue(this, 'method') || 'GET';
      var action = formValue(this, 'action') || w.location.href;
      var v = strictHere() ? { reason: 'read-only', why: NO_SUBMIT_ON_IDENTITY } : judge(method, action);
      if (v) { report(method, action, v); return; }
      sent(method, action, formValue(this, 'target'));
      return realFormSubmit.apply(this, arguments);
    };
  }
  // "On open": no person-made event has reached the page since it opened, or since its last route change (a client-side navigation that
  // changed the path). Any event counts, trusted or not: a write that follows a scripted click is never called a write on open.
  var evTarget = typeof w.addEventListener === 'function' ? w : w.document;
  var ACTED = ['pointerdown', 'mousedown', 'touchstart', 'click', 'keydown', 'input', 'change', 'submit'];
  for (var ai = 0; ai < ACTED.length; ai++) evTarget.addEventListener(ACTED[ai], function () { state.acted = true; }, true);
  var curPath = w.location.pathname;
  function routed() { var p = w.location.pathname; if (p !== curPath) { curPath = p; state.acted = false; } }
  var hist = w.history;
  if (hist && typeof hist.pushState === 'function') {
    var realPush = hist.pushState;
    hist.pushState = function () {
      var out = realPush.apply(this, arguments);
      routed();
      return out;
    };
  }
  if (typeof w.addEventListener === 'function') w.addEventListener('popstate', routed);
  Object.defineProperty(w, '__hoikeGuard', { value: Object.freeze({ cfg: cfg, allow: function (on) { state.allowed = !!on; return state.allowed; }, signIn: function (key) { state.signingIn = signInKey !== null && key === signInKey; return state.signingIn; }, sent: function () { return JSON.stringify(made); } }), enumerable: false, configurable: false, writable: false });
  return 'installed';
})()`;
}

/** The script a step that is allowed to make a denied write runs before it (`allow(true)`), and after it (`allow(false)`). */
export const allowDeniedScript = (allowed: boolean): string => `(function () { var g = window.__hoikeGuard; return g ? g.allow(${allowed ? 'true' : 'false'}) : 'no guard'; })()`;

/** Lets the document it runs in write, for a sign-in recipe. Answers `true` when it does. */
export const signInScript = (key: string): string => `(function () { var g = window.__hoikeGuard; return g && g.signIn ? g.signIn(${JSON.stringify(key)}) : 'no guard'; })()`;

/**
 * Takes the guard's `[hoike-blocked]` lines out of a step's console messages, and returns them with what is left. A page can write the same
 * words to its own console, which can only make a report that something was blocked: it blocks and allows nothing.
 */
export function splitBlockedMessages(messages: unknown): { rest: unknown; blocked: BlockedWrite[] } {
  if (!Array.isArray(messages)) return { rest: messages, blocked: [] };
  const rest: unknown[] = [];
  const blocked: BlockedWrite[] = [];
  const seen = new Set<string>();
  for (const raw of messages) {
    const text = raw !== null && typeof raw === 'object' ? (raw as { text?: unknown }).text : undefined;
    if (typeof text !== 'string' || !text.startsWith(BLOCKED_MARKER)) {
      rest.push(raw);
      continue;
    }
    const b = parseBlockedLine(text.slice(BLOCKED_MARKER.length));
    if (b === undefined) continue; // not ours: dropped, as a marker line is never shown as the app's console
    const key = blockedKey(b);
    if (seen.has(key)) continue; // a retrying page reports the same call more than once
    seen.add(key);
    blocked.push(b);
  }
  return { rest, blocked };
}

/** One `[hoike-blocked]` line (the text after the marker) as a BlockedWrite, or undefined for a line the guard did not write. */
export function parseBlockedLine(text: string): BlockedWrite | undefined {
  try {
    const j = JSON.parse(text) as { m?: unknown; p?: unknown; r?: unknown; w?: unknown; o?: unknown };
    if (typeof j.m !== 'string' || typeof j.p !== 'string' || (j.r !== 'read-only' && j.r !== 'denied')) return undefined;
    return {
      method: j.m.toUpperCase().slice(0, 10), path: j.p.slice(0, 300), reason: j.r, why: typeof j.w === 'string' ? j.w.slice(0, 200) : 'blocked',
      ...(j.o === 1 ? { onOpen: true as const } : {}),
    };
  } catch {
    return undefined;
  }
}

/** What the document it runs in has sent that may write, as JSON (`parseSentWrites`). */
export const sentWritesScript = (): string => `(function () { var g = window.__hoikeGuard; return g && g.sent ? g.sent() : '[]'; })()`;

export function parseSentWrites(answer: unknown): SentWrite[] {
  try {
    const list = JSON.parse(String(answer)) as unknown;
    return Array.isArray(list) ? list.flatMap((l) => parseNewTabForm(JSON.stringify(l)) ?? []) : [];
  } catch {
    return [];
  }
}

/** A write the guard let through: a form that posts into a new tab (its console line), or one in a document's own list. `id` is new for each, so a line read twice is one form. */
export interface SentWrite { id: string; method: string; url: string; at?: number }

/** The guard's line for such a form (the text after the marker), or undefined for any other line. */
export function parseNewTabForm(text: string): SentWrite | undefined {
  try {
    const j = JSON.parse(text) as { s?: unknown; m?: unknown; u?: unknown; t?: unknown };
    if (typeof j.s !== 'string' || typeof j.m !== 'string' || typeof j.u !== 'string' || !/^https?:$/.test(new URL(j.u).protocol)) return undefined;
    return { id: j.s.slice(0, 60), method: j.m.toUpperCase().slice(0, 10), url: j.u.slice(0, 2_000), ...(typeof j.t === 'number' && j.t >= 0 ? { at: Math.round(j.t) } : {}) };
  } catch {
    return undefined;
  }
}

/** The guard's line that takes such a form back (the page canceled it), as the form's id. */
export function parseNewTabFormCanceled(text: string): string | undefined {
  try {
    const j = JSON.parse(text) as { x?: unknown };
    return typeof j.x === 'string' ? j.x.slice(0, 60) : undefined;
  } catch {
    return undefined;
  }
}

/** What makes two blocked calls the same report: the call, the reason and whether it was on open. */
export const blockedKey = (b: BlockedWrite): string => `${b.method} ${b.path} ${b.reason} ${b.onOpen === true ? 'open' : ''}`;

/** The request guard as an init-script part: first in the script, before any page script (F-17), and its lines are taken out of the console. */
export function requestGuardPart(spec: RequestGuardSpec, signInKey?: string): InitScriptPart {
  return {
    name: 'request-guard',
    version: '4',
    order: 0,
    required: true,
    appliesTo: () => true,
    source: () => requestGuardScript(spec, signInKey),
    consolePrefix: BLOCKED_MARKER,
    readLine: (text): InitScriptEvent | undefined => {
      const data = parseBlockedLine(text);
      if (data !== undefined) return { part: 'request-guard', kind: 'blocked', data };
      const form = parseNewTabForm(text);
      if (form !== undefined) return { part: 'request-guard', kind: 'new-tab-form', data: form };
      const canceled = parseNewTabFormCanceled(text);
      return canceled === undefined ? undefined : { part: 'request-guard', kind: 'new-tab-form-canceled', data: canceled };
    },
  };
}
