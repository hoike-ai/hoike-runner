import { createHash } from 'node:crypto';
import type { BlockedWrite, RequestGuardSpec } from '../../core/driver.js';
import { SAFE_METHODS } from '../../contract/safety.js';
import type { InitScriptEvent, InitScriptPart } from './init-script-part.js';
import { knownReadSource } from './known-reads.js';

// The in-page request guard: a read-only browser blocks changes sent by unsafe methods, and is not only checked after each step.
//
// agent-browser can abort a request by its URL (`network route`), but it cannot tell a POST from a GET, and a tRPC query and a mutation
// share one URL. So the guard is a small script that runs before any page script in every document (`addinitscript`) and in the current one
// (`eval`). It replaces the page's `fetch`, `XMLHttpRequest.send`, `navigator.sendBeacon` and form submit, and judges each call to the app's own
// origin BEFORE it leaves the browser:
//   - `blockUnsafe`: any POST, PUT, PATCH or DELETE to the app's /api/ is refused (a read-only browser); with `blockEveryPath`, to any path;
//     With `letReads`, a GraphQL call with queries only still goes (`known-reads.ts`), and is reported, so the network record's write guard knows it too. So does a call that a person
//     said only reads (`readCalls`), which the write guard knows from the same rules;
//     A link's `ping`, which leaves by no call of a script, is taken off the link as it is followed;
//     No WebSocket to the app opens (nor a WebSocketStream or a WebTransport), unless its path is on that same list: what is sent through one can write, and nobody outside the page can stop
//     it or read it in time. The step says so as a warning, and goes on;
//     No worker of any type starts either: its calls leave from outside the page, where this script can't judge them;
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
// What it is: prevention for the app's own UI, with the page left as it was. What it is not: a wall. That is `network-guard.ts`, which judges the same calls again as they leave the browser, whatever sent
// them, and puts this script in every new tab. A GET may still write, a WebSocket is judged by this script alone (Chrome holds none back for a second connection), and the HAR-based write guards stay as the backstop.

/** U+2028 and U+2029 end a line in script source, so they are written out in the settings. */
const LS = new RegExp(String.fromCharCode(0x2028), 'g');
const PS = new RegExp(String.fromCharCode(0x2029), 'g');

/**
 * What the runner's own connection puts in every document it met before its first line ran (`network-guard.ts`): the guard takes it out of the page's reach and tells the runner
 * through it what the console can't: a refusal in a tab that closes at once, and, with the browser's key, each write that it lets go while a recipe signs in.
 */
export const TELL = '__hoikeTell';

/** What the guard tells of a write to the app that it lets go while a recipe signs in. `back`: the page canceled it after all. */
export interface PassLine { method: string; url: string; back: boolean }
/** Such a line, or undefined for any other. Only the guard knows the key, so no page can write one. */
export function parsePassLine(text: string, key: string): PassLine | undefined {
  if (!text.startsWith(`${key} `)) return undefined;
  const [sign, method, url] = text.slice(key.length + 1).split(' ');
  return method === undefined || url === undefined ? undefined : { method, url, back: sign === '-' };
}

/** The console marker the guard reports through. */
export const BLOCKED_MARKER = '[hoike-blocked] ';

// A read-only browser and its sign-in: signing in is itself a POST to the app. So a browser that signs in by a recipe is given a KEY, made new for that one browser
// and held by the runner alone (`session/sign-in.ts`), and the runner counts what the sign-in may write on the app:
//   - `signIn(key)` lets the document it runs in send ONE write to the app. Any more wait there (`hold`) until the runner lets them go with `release(key, n, seen)`, or are refused;
//     `seen` is what `waits()` answered before the runner looked at the page and found the sign-in unfinished: only that document, and only what waited in it by then, is let go. The
//     browser may be on the next page by the time it is told, the one the sign-in came back to, and that page's own writes are no part of signing in;
//   - `signIn('')` ends that: what waits is refused, and so is every later write;
//   - a call that a person said is part of signing in (`signInCalls`) is not counted. It waits too, until the runner speaks to the document with the key (`release(key, 0)` is enough);
//     from then on it passes there, until `signIn('')`;
//   - a call that only reads goes at once, as it always does, and is never counted;
//   - a document that opens while the marker cookie is there (a page the sign-in was sent on to), and a page of the recipe's sign-in site, hold their writes to the app the same way.
// What is sent to the recipe's sign-in site itself (`signInOrigins`) is not judged, before anything is typed or after, unless the site is one of the environment's listed addresses too. A listed
// one is sent anything but what the deny list names by its own pages alone: that is how a provider signs in. From any other page, the app's own above all, a write to it is a write to the app.
// `over()` ends that for a page of the address too: `network-guard.ts` calls it in every document that opens after the sign-in. No live connection to a listed address opens at any time.
// This script can't see all that a page sends, so none of this lets a write out: `network-guard.ts` stops every one that the guard didn't name to it (`pass`), and keeps the count.
// The deny list stays. The key is inside the guard's own function, where no script of a page can read it, and it is not in the settings a page can see. A page can read the marker,
// which only makes its writes wait. The runner leaves the last document before the work starts.

/** The cookie that says a sign-in is under way, on the app's own hosts. */
export const SIGN_IN_COOKIE = '__hoike_signing_in';
/** Its value: this one browser's, and nothing of the key can be told from it. */
export const signInMarker = (key: string): string => createHash('sha256').update(`marker ${key}`).digest('hex').slice(0, 32);
/** Its value while only the calls a person said are part of signing in may wait: nothing was typed yet, or the sign-in was sent and the recipe went on to something else. */
export const signInCallsMarker = (key: string): string => signInMarker(`calls ${key}`);
/** Why a read-only browser stops a write on the app. A step names such a call for a person to say that it only reads (`readCalls`), and a sign-in for one to say that it is part of signing in (`signInCalls`). */
export const READ_ONLY = 'this browser is read-only';
/** Why no WebSocket to the app opens in a read-only browser, and what stands where a call's method would. */
export const NO_SOCKET = 'a read-only browser opens no live connection';
export const SOCKET = 'WEBSOCKET';
/** Why a page of the sign-in may not send to a site that is neither the app's nor one the recipe names. */
export const UNLISTED_SITE = 'a page of the sign-in sends only the sign-in';
/** What `signIn` and `where` answer on a page of the recipe's sign-in site. */
export const PROVIDER = 'provider';
/** A write nobody lets go is refused after this. */
const HOLD_MS = 25_000;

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
    ...(spec.letReads === true ? { letReads: true } : {}),
    ...(spec.readCalls !== undefined && spec.readCalls.length > 0 ? { readCalls: spec.readCalls.map((c) => ({ method: c.method, path: c.path })) } : {}),
    ...(spec.signInOrigins !== undefined && spec.signInOrigins.length > 0 ? { signInOrigins: spec.signInOrigins } : {}),
    ...(spec.otherOrigins !== undefined && spec.otherOrigins.length > 0 ? { otherOrigins: spec.otherOrigins } : {}),
    ...(spec.signInCalls !== undefined && spec.signInCalls.length > 0 ? { signInCalls: spec.signInCalls.map((c) => ({ method: c.method, path: c.path })) } : {}),
  }).replace(LS, String.raw`\u2028`).replace(PS, String.raw`\u2029`);
  return `(function () {
  var cfg = ${cfg};
  var w = window;
  // Installed already (by the init script): this run only says whether it is what was asked for. It changes nothing: the installed settings are frozen.
  if (w.__hoikeGuard) return JSON.stringify(w.__hoikeGuard.cfg) === JSON.stringify(cfg) ? 'updated' : 'differs';
  function freeze(o) { if (o && typeof o === 'object') { var ks = Object.keys(o); for (var q = 0; q < ks.length; q++) freeze(o[ks[q]]); Object.freeze(o); } return o; }
  freeze(cfg);
  var tellRunner = typeof w[${JSON.stringify(TELL)}] === 'function' ? w[${JSON.stringify(TELL)}] : null;
  if (tellRunner) try { delete w[${JSON.stringify(TELL)}]; } catch (e) { /* a page that calls it can only report what never happened */ }
  var SAFE = ${JSON.stringify(Object.fromEntries(SAFE_METHODS.map((m) => [m, 1])))};
  var state = { allowed: false, acted: false, signingIn: false, left: 0, calls: false, over: false };
  var signInKey = ${JSON.stringify(signInKey ?? null)};
  function provider() { return !!(cfg.signInOrigins && w.location && cfg.signInOrigins.indexOf(w.location.origin) >= 0); }
  function marked(value) {
    if (signInKey === null) return false;
    try { return ('; ' + w.document.cookie + ';').indexOf(${JSON.stringify(`; ${SIGN_IN_COOKIE}=`)} + value + ';') >= 0; } catch (e) { return false; }
  }
  // Read once, as the document starts: one that the runner has ended is never opened again by it.
  var opened = marked(${JSON.stringify(signInKey !== undefined ? signInMarker(signInKey) : '')});
  var openedForCalls = opened || marked(${JSON.stringify(signInKey !== undefined ? signInCallsMarker(signInKey) : '')});
  // A form that was let through and whose event is still going round: it is a write only if the page does not cancel it.
  var formEvent = null;
  var waiting = [];
  var held = 0;
  // The app's writes this document was refused, for the runner to name.
  var refused = [];
  // The sites this page of the sign-in may not send to, because the recipe doesn't name them.
  var unlisted = [];
  function mayHold() { return signInKey !== null && !state.over && (state.signingIn || opened || provider()); }
  /** Is this call on a list a person keeps (the calls that only read, or the ones that are part of signing in)? */
  function listed(calls, m, path) {
    var l = calls || [];
    for (var i = 0; i < l.length; i++) if (l[i].method === m && rx([l[i].path]).some(function (re) { return re.test(path); })) return true;
    return false;
  }
  function left() { return state.left - (formEvent && !formEvent.defaultPrevented ? 1 : 0); }
  function hold(method, url, v, go) {
    var item = { go: go, nth: ++held, call: !!v.call, no: function () { report(method, url, v); if (item.fail) item.fail(); } };
    waiting.push(item);
    setTimeout(function () { var i = waiting.indexOf(item); if (i >= 0) { waiting.splice(i, 1); item.no(); } }, ${String(HOLD_MS)});
    return item;
  }
  function letCallsGo() {
    state.calls = true;
    var calls = waiting.filter(function (i) { return i.call; });
    waiting = waiting.filter(function (i) { return !i.call; });
    for (var i = 0; i < calls.length; i++) calls[i].go();
  }
  function refuseWaiting() { var all = waiting; waiting = []; for (var i = 0; i < all.length; i++) all[i].no(); }
  var NO_WRITE_ON_IDENTITY = 'identity provider pages are read-only';
  // A form is refused on an identity page whatever its method: a GET form would put what was typed (an email address) in the address. The report says it was a form, so
  // a refused GET is not mistaken for a plain GET (which is never refused: reads are the page itself).
  var NO_SUBMIT_ON_IDENTITY = 'a form on an identity provider page is never submitted';
  function rx(list) { var out = []; for (var i = 0; i < list.length; i++) { try { out.push(new RegExp(list[i].pattern !== undefined ? list[i].pattern : list[i])); } catch (e) { /* a bad pattern blocks nothing */ } } return out; }
  // A frame made by the page (srcdoc, about:blank) has no address of its own to complete one from: the browser uses the document's base, and its origin is the page's.
  function parse(url) { try { return new URL(String(url), w.document.baseURI || w.location.href); } catch (e) { return null; } }
  function decode(s) { try { return decodeURIComponent(s); } catch (e) { return s; } }
  // An identity provider's hosted page (the document's own origin is on the list) is judged strictly: nothing unsafe leaves it, to any origin.
  function strictHere() {
    var here = w.location && w.location.origin;
    if (here === 'null' && w.origin) here = w.origin;
    return !!(!state.signingIn && here && cfg.identityOrigins && cfg.identityOrigins.indexOf(here) >= 0);
  }
  var knownRead = ${spec.letReads === true ? knownReadSource() : 'null'};
  function letThrough(method, path, search, body) {
    if (listed(cfg.readCalls, method, path)) return true;
    if (!cfg.letReads || !knownRead(method, path + search, typeof body === 'string' ? body : null)) return false;
    try { console.error(${JSON.stringify(BLOCKED_MARKER)} + JSON.stringify({ g: 1, m: 'POST', p: path })); } catch (e) { /* nothing to report to */ }
    return true;
  }
  function judge(method, url, body) {
    var c = cfg;
    var m = String(method || 'GET').toUpperCase();
    if (strictHere()) return SAFE[m] ? null : { reason: 'read-only', why: NO_WRITE_ON_IDENTITY };
    var u = parse(url);
    var ofSignIn = !!(u && c.signInOrigins && c.signInOrigins.indexOf(u.origin) >= 0);
    if (!u || c.origins.indexOf(u.origin) < 0) return !ofSignIn && !SAFE[m] && provider() && !state.signingIn ? { reason: 'read-only', why: ${JSON.stringify(UNLISTED_SITE)} } : null;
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
    // The page's own address, as the browser gives it: no script can set it without leaving the page.
    if (ofSignIn && !state.over && w.location.origin === u.origin) return null;
    if (c.blockUnsafe && !SAFE[m] && (c.blockEveryPath || path === '/api' || path.indexOf('/api/') === 0)) {
      var allow = rx(c.allowUnsafePaths);
      for (var k = 0; k < allow.length; k++) if (allow[k].test(path)) return null;
      if (letThrough(m, path, u.search, body)) return null;
      if (listed(c.signInCalls, m, path)) return state.calls ? null : { reason: 'read-only', why: ${JSON.stringify(READ_ONLY)}, call: true, hold: mayHold() || openedForCalls };
      if (left() > 0) return { spend: true };
      return { reason: 'read-only', why: ${JSON.stringify(READ_ONLY)}, hold: mayHold() };
    }
    return null;
  }
  /** The judge's answer for a request that leaves at once: one of the sign-in's own is counted. Null: it may go. */
  function judged(method, url, body) {
    var v = judge(method, url, body);
    if (v && v.spend) { state.left--; return null; }
    return v;
  }
  function report(method, url, v) {
    var u = parse(url);
    var line = { m: String(method || 'GET').toUpperCase(), p: u ? u.pathname : String(url), r: v.reason, w: v.why };
    if (v.why === ${JSON.stringify(READ_ONLY)} && u) {
      if (cfg.otherOrigins && cfg.otherOrigins.indexOf(u.origin) >= 0) line.h = u.origin;
      var call = line.m + ' ' + (line.h || '') + line.p;
      if (refused.length < 50 && refused.indexOf(call) < 0) refused.push(call);
    }
    if (v.why === ${JSON.stringify(UNLISTED_SITE)} && u) {
      line.h = u.origin;
      if (unlisted.length < 50 && unlisted.indexOf(u.origin) < 0) unlisted.push(u.origin);
    }
    if (!state.acted) line.o = 1; // the page had not been acted on since it opened (or since its last route change): a write on open
    try { console.error(${JSON.stringify(BLOCKED_MARKER)} + JSON.stringify(line)); } catch (e) { /* nothing to report to */ }
    if (tellRunner) tellRunner(JSON.stringify(line));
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
  function add(l) { if (l) made.push(l); if (made.length > 500) made.shift(); }
  /** Tells the runner's own connection, just before it leaves, that this write to the app may. Joined as plain text: nothing of the page runs on it. */
  function pass(method, url, back) {
    if (!tellRunner || signInKey === null || state.over) return;
    var m = String(method || 'GET').toUpperCase();
    var u = SAFE[m] ? null : parse(url);
    if (!u || cfg.origins.indexOf(u.origin) < 0) return;
    u.hash = '';
    tellRunner(signInKey + (back ? ' - ' : ' + ') + m + ' ' + u.href);
  }
  function keep(method, url) { pass(method, url); add(writeOf(method, url)); }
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
    pass(method, action);
    if (ev) setTimeout(function () { if (ev.defaultPrevented) pass(method, action, true); }, 0);
    if (!opensTab(target || baseTarget())) {
      if (ev) setTimeout(function () { if (!ev.defaultPrevented) add(writeOf(method, action)); }, 0); else add(writeOf(method, action));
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
      var v = judged(method, url, init && init.body);
      if (v) {
        var no = new TypeError('Hoike blocked this request: ' + v.why);
        if (!v.hold) { report(method, url, v); return Promise.reject(no); }
        var self = this, args = arguments;
        return new Promise(function (yes, fail) {
          hold(method, url, v, function () { keep(method, url); yes(realFetch.apply(self, args)); }).fail = function () { fail(no); };
        });
      }
      keep(method, url);
      return realFetch.apply(this, arguments);
    };
  }
  var X = w.XMLHttpRequest && w.XMLHttpRequest.prototype;
  if (X) {
    var realOpen = X.open;
    var realSend = X.send;
    X.open = function (method, url, async) { this.__hoikeReq = { m: method, u: url, wait: arguments.length < 3 || !!async }; return realOpen.apply(this, arguments); };
    X.send = function (body) {
      var r = this.__hoikeReq;
      var v = r ? judged(r.m, r.u, body) : null;
      if (v) {
        var self = this, args = arguments;
        var failed = function () { setTimeout(function () { try { var e = new ProgressEvent('error'); if (typeof self.onerror === 'function') self.onerror(e); self.dispatchEvent(e); } catch (x) { /* a page that cannot take the event just never hears back */ } }, 0); };
        if (v.hold && r.wait) hold(r.m, r.u, v, function () { if (self.__hoikeReq !== r) return; keep(r.m, r.u); realSend.apply(self, args); }).fail = failed;
        else { report(r.m, r.u, v); failed(); }
        return;
      }
      if (r) keep(r.m, r.u);
      return realSend.apply(this, arguments);
    };
  }
  // As a browser that has service workers switched off: the app's own page works without one. An app that never looks at the answer logs no error for it.
  var SW = w.ServiceWorkerContainer && w.ServiceWorkerContainer.prototype;
  if (cfg.blockUnsafe && SW && typeof SW.register === 'function') {
    SW.register = function () {
      var no = Promise.reject(new DOMException('Hoike blocked this service worker: ' + ${JSON.stringify(READ_ONLY)}, 'SecurityError'));
      no.catch(function () { /* the page's own handlers still hear it */ });
      return no;
    };
  }
  // No worker starts either, for the same reason. The page hears what it hears when its own content policy forbids one: an error event, so an app that can do without one goes on.
  function noWorker(name) {
    var Real = w[name];
    if (!cfg.blockUnsafe || typeof Real !== 'function') return;
    w[name] = function () {
      if (!new.target) throw new TypeError("Failed to construct '" + name + "': Please use the 'new' operator, this DOM object constructor cannot be called as a function.");
      var t = new EventTarget();
      Object.setPrototypeOf(t, Real.prototype);
      function quiet() { /* there is nobody to hear it */ }
      var own = { onerror: null, onmessage: null, onmessageerror: null, postMessage: quiet, terminate: quiet };
      if (name === 'SharedWorker') own = { onerror: null, port: new MessageChannel().port1 };
      Object.keys(own).forEach(function (k) { Object.defineProperty(t, k, { value: own[k], writable: true, configurable: true, enumerable: true }); });
      setTimeout(function () {
        var e = new Event('error', { cancelable: true });
        if (typeof t.onerror === 'function') t.onerror(e);
        t.dispatchEvent(e);
      }, 0);
      return t;
    };
    w[name].prototype = Real.prototype;
  }
  noWorker('Worker');
  noWorker('SharedWorker');
  // A WebSocket: the page's own origins, the paths that are never the app's data and the calls that only read are the ones of every other call. A list has no method for a socket, so its path is enough.
  function socketRefused(url) {
    var u = cfg.blockUnsafe ? parse(url) : null;
    if (!u || !/^(wss?|https?):$/.test(u.protocol)) return false;
    if (strictHere()) return true;
    if (cfg.origins.indexOf(u.origin.replace(/^ws/, 'http')) < 0) return false;
    var path = u.pathname;
    if (!cfg.blockEveryPath && path !== '/api' && path.indexOf('/api/') !== 0) return false;
    function on(re) { return re.test(path); }
    if (rx(cfg.allowUnsafePaths).some(on)) return false;
    return !(cfg.readCalls || []).some(function (c) { return rx([c.path]).some(on); });
  }
  // A development server's own socket, which only says that its code has changed. It is refused as every other, but the page is left waiting and nothing is said: told that it failed, the page of a
  // development server loads itself again and again to get it back.
  function developmentSocket(url, protocols) {
    return /\\/_next\\/(webpack-)?hmr$/.test(parse(url).pathname) || [].concat(protocols || []).some(function (p) { return p === 'vite-hmr' || p === 'vite-ping'; });
  }
  function refusedSocket(proto, url, quiet) {
    var t = new EventTarget();
    Object.setPrototypeOf(t, proto);
    var ready = 0;
    function end() {
      if (ready === 3) return;
      ready = 3;
      [new Event('error'), new CloseEvent('close', { code: 1006, wasClean: false })].forEach(function (e) {
        var h = t['on' + e.type];
        if (typeof h === 'function') h.call(t, e);
        t.dispatchEvent(e);
      });
    }
    var own = { url: parse(url).href, protocol: '', extensions: '', bufferedAmount: 0, binaryType: 'blob', onopen: null, onmessage: null, onerror: null, onclose: null,
      send: function () { if (ready === 0) throw new DOMException("Failed to execute 'send' on 'WebSocket': Still in CONNECTING state.", 'InvalidStateError'); },
      close: function () { setTimeout(end, 0); } };
    Object.keys(own).forEach(function (k) { Object.defineProperty(t, k, { value: own[k], writable: true, configurable: true, enumerable: true }); });
    Object.defineProperty(t, 'readyState', { get: function () { return ready; }, configurable: true, enumerable: true });
    if (!quiet) setTimeout(end, 0);
    return t;
  }
  ['WebSocket', 'WebSocketStream', 'WebTransport'].forEach(function (name) {
    var Real = w[name];
    if (!cfg.blockUnsafe || typeof Real !== 'function') return;
    w[name] = new Proxy(Real, { construct: function (target, args, made) {
      // Written out once: an object could name one address here and another to the browser.
      if (args.length > 0) args = [String(args[0])].concat([].slice.call(args, 1));
      if (args.length === 0 || !socketRefused(args[0])) return Reflect.construct(target, args, made);
      var quiet = name === 'WebSocket' && developmentSocket(args[0], args[1]);
      if (!quiet) report(${JSON.stringify(SOCKET)}, args[0], { reason: 'read-only', why: ${JSON.stringify(NO_SOCKET)} });
      if (name !== 'WebSocket') throw new DOMException('Hoike blocked this connection: ' + ${JSON.stringify(NO_SOCKET)}, 'NotAllowedError');
      return refusedSocket(made.prototype, args[0], quiet);
    } });
    // The page's own way back to the browser's constructor.
    try { Object.defineProperty(Real.prototype, 'constructor', { value: w[name], writable: true, configurable: true, enumerable: false }); } catch (e) { /* it stays the wrapper's own */ }
  });
  // It sends when the page is left, after the step that asked for it: a write is refused, and said, when it is asked for.
  if (cfg.blockUnsafe && typeof w.fetchLater === 'function') {
    var realLater = w.fetchLater;
    w.fetchLater = function (input, init) {
      var isReq = typeof Request !== 'undefined' && input instanceof Request;
      var method = (init && init.method) || (isReq ? input.method : 'GET');
      var url = isReq ? input.url : input;
      var v = judge(method, url, init && init.body);
      if (!v) return realLater.apply(this, arguments);
      report(method, url, v);
      throw new DOMException('Hoike blocked this request: ' + ${JSON.stringify(READ_ONLY)}, 'NotAllowedError');
    };
  }
  var nav = w.navigator;
  if (nav && typeof nav.sendBeacon === 'function') {
    var realBeacon = nav.sendBeacon;
    nav.sendBeacon = function (url) {
      var v = judged('POST', url);
      if (v && v.hold) { var self = this, args = arguments; hold('POST', url, v, function () { keep('POST', url); realBeacon.apply(self, args); }); return true; }
      if (v) { report('POST', url, v); return false; }
      keep('POST', url);
      return realBeacon.apply(this, arguments);
    };
  }
  // A link's ping is a POST that the browser sends as the link is followed. What may not go is taken off the link first. While a sign-in is under way none is counted, held or told: a
  // ping is no part of signing in.
  var EP = w.Element && w.Element.prototype;
  if (EP && EP.getAttribute) {
    var getAttr = EP.getAttribute, setAttr = EP.setAttribute, dropAttr = EP.removeAttribute;
    var dropPings = function (a) {
      if (!a || a.nodeType !== 1 || !/^(a|area)$/i.test(a.localName)) return;
      var list = getAttr.call(a, 'ping');
      if (!list) return;
      var all = list.split(/\\s+/).filter(Boolean);
      var kept = all.filter(function (url) {
        var v = judge('POST', url);
        if (v && !v.hold && !v.spend) report('POST', url, v);
        return !v;
      });
      if (kept.length === 0) dropAttr.call(a, 'ping'); else if (kept.length < all.length) setAttr.call(a, 'ping', kept.join(' '));
    };
    var dropAround = function (n) { for (; n; n = n.parentNode || n.host) { dropPings(n); watchForms(n); } };
    var onFollow = function (ev) { (ev.composedPath ? ev.composedPath() : []).forEach(function (n) { dropPings(n); watchForms(n); }); };
    // As the click comes in, and again as it goes out: a handler of the page can put one on.
    var watchLinks = function (t) { ['click', 'auxclick'].forEach(function (k) { t.addEventListener(k, onFollow, true); t.addEventListener(k, onFollow); }); };
    watchLinks(w);
    // No click on a link that is not in the document comes by the window, and one inside a closed shadow root does not say which link it is.
    var EH = w.HTMLElement && w.HTMLElement.prototype;
    if (EH && EH.click) { var realClick = EH.click; EH.click = function () { dropAround(this); return realClick.apply(this, arguments); }; }
    var ET = w.EventTarget && w.EventTarget.prototype;
    if (ET && ET.dispatchEvent) { var realDispatch = ET.dispatchEvent; ET.dispatchEvent = function (ev) { if (ev && ev.type === 'click' && this && this.nodeType === 1) dropAround(this); return realDispatch.apply(this, arguments); }; }
    if (EP.attachShadow) { var realShadow = EP.attachShadow; EP.attachShadow = function () { var r = realShadow.apply(this, arguments); watchForms(r); if (r.mode === 'closed') watchLinks(r); return r; }; }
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
  // A submit event stays inside the shadow root its form is in, so each root is listened to as well: as it is made, or as a click or a script reaches into it. One that no script can
  // reach is left to the runner's own connection.
  function watchForms(n) { if (n && n.nodeType === 11 && n.host) n.addEventListener('submit', onSubmit, true); }
  var lastSubmit = null;
  function onSubmit(ev) {
    if (ev === lastSubmit) return; // a form shown through a slot is met by the document and by the root around the slot
    lastSubmit = ev;
    var f = ev.target;
    if (!f || !f.tagName || String(f.tagName).toUpperCase() !== 'FORM') return;
    var sub = ev.submitter && ev.submitter.getAttribute ? ev.submitter : null;
    var method = (sub && sub.getAttribute('formmethod')) || formValue(f, 'method') || 'GET';
    var action = (sub && sub.getAttribute('formaction')) || formValue(f, 'action') || w.location.href;
    // An identity provider's page never submits anything, a GET form included: the person types, Hoike reads.
    var v = strictHere() ? { reason: 'read-only', why: NO_SUBMIT_ON_IDENTITY } : judge(method, action);
    if (v && v.spend) {
      // Counted once the page has had its say: one that cancels the form sends it itself, and that is the write.
      formEvent = ev;
      setTimeout(function () { if (formEvent === ev) formEvent = null; if (!ev.defaultPrevented) state.left--; }, 0);
    } else if (v) {
      ev.preventDefault(); ev.stopImmediatePropagation();
      // Let go, the form is submitted again as it was, so the page's own handlers see it then.
      if (v.hold && typeof f.requestSubmit === 'function') hold(method, action, v, function () { if (!v.call) state.left++; try { f.requestSubmit(sub); } catch (e) { f.requestSubmit(); } });
      else report(method, action, v);
      return;
    }
    sent(method, action, (sub && sub.getAttribute('formtarget')) || formValue(f, 'target'), ev);
  }
  w.document.addEventListener('submit', onSubmit, true);
  if (FP && typeof FP.requestSubmit === 'function') {
    var realRequest = FP.requestSubmit;
    FP.requestSubmit = function () { watchForms(this.getRootNode()); return realRequest.apply(this, arguments); };
  }
  // form.submit() called by a script raises no submit event, so a page that posts a form when it opens is judged here too.
  if (FP && typeof FP.submit === 'function') {
    var realFormSubmit = FP.submit;
    FP.submit = function () {
      var method = formValue(this, 'method') || 'GET';
      var action = formValue(this, 'action') || w.location.href;
      var v = strictHere() ? { reason: 'read-only', why: NO_SUBMIT_ON_IDENTITY } : judged(method, action);
      var self = this;
      if (v && v.hold) { hold(method, action, v, function () { sent(method, action, formValue(self, 'target')); realFormSubmit.call(self); }); return; }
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
  function signIn(key) {
    state.signingIn = signInKey !== null && key === signInKey;
    opened = openedForCalls = state.calls = false;
    state.left = state.signingIn && !provider() ? 1 : 0;
    if (!state.signingIn) { if (!provider()) refuseWaiting(); return false; }
    letCallsGo();
    return provider() ? ${JSON.stringify(PROVIDER)} : true;
  }
  /** This document, and how many writes it has held so far. Nothing while it is still being read in: a look at it could not show yet that the sign-in is done. */
  function waits() { return w.document.readyState === 'loading' ? '' : sentTag + ' ' + held; }
  /**
   * Lets the calls a person said are part of signing in go, now and from here on, and up to n of the other writes that wait, the oldest first. Answers how many of those went.
   * With seen, in the document that answered it alone, and of those writes only the ones that waited then.
   */
  function release(key, n, seen) {
    if (signInKey === null || key !== signInKey) return 0;
    var at = seen === undefined ? [sentTag, held] : seen.split(' ');
    if (at[0] !== sentTag) return 0;
    letCallsGo();
    var went = 0;
    while (went < n && waiting.length > 0 && waiting[0].nth <= Number(at[1])) { went++; waiting.shift().go(); }
    return went;
  }
  /** The sign-in is over, for as long as this document lives. A page that calls it only holds itself to more. */
  function over() { signIn(''); state.over = true; refuseWaiting(); }
  Object.defineProperty(w, '__hoikeGuard', { value: Object.freeze({ cfg: cfg, allow: function (on) { state.allowed = !!on; return state.allowed; }, signIn: signIn, waits: waits, release: release, over: over, where: function () { return provider() ? ${JSON.stringify(PROVIDER)} : 'app'; }, sent: function () { return JSON.stringify(made); }, refused: function () { return JSON.stringify(refused); }, unlisted: function () { return JSON.stringify(unlisted); } }), enumerable: false, configurable: false, writable: false });
  return 'installed';
})()`;
}

/** The script a step that is allowed to make a denied write runs before it (`allow(true)`), and after it (`allow(false)`). */
export const allowDeniedScript = (allowed: boolean): string => `(function () { var g = window.__hoikeGuard; return g ? g.allow(${allowed ? 'true' : 'false'}) : 'no guard'; })()`;

/** Lets the document it runs in send one write to the app, for a sign-in recipe. Answers `true`, or `PROVIDER` on the sign-in site's own page, which has none to count. With any other key it ends that, and answers `false`. */
export const signInScript = (key: string): string => `(function () { var g = window.__hoikeGuard; return g && g.signIn ? g.signIn(${JSON.stringify(key)}) : 'no guard'; })()`;

/** Tells the document that the sign-in is over: from here on nothing in it is let go as a part of one, on the sign-in site's own pages too. */
export const signInOverScript = (): string => `(function () { var g = window.__hoikeGuard; if (g) g.over(); })()`;

/** Which document this is and what waits in it, for `releaseScript`. Asked before the page is looked at. Empty while the page is still loading. */
export const waitsScript = (): string => `(function () { var g = window.__hoikeGuard; return g && g.waits ? g.waits() : ''; })()`;

/** Lets the document's sign-in calls go, now and from here on, and up to `n` of its other waiting writes: with `seen` (`waitsScript`), only there and only what waited then. Answers how many of those went. */
export const releaseScript = (key: string, n: number, seen?: string): string => `(function () { var g = window.__hoikeGuard; return g && g.release ? g.release(${[key, n, ...(seen !== undefined ? [seen] : [])].map((v) => JSON.stringify(v)).join(', ')}) : 0; })()`;

/** The app's writes the document was refused because the browser is read-only, as a JSON list of `POST /path`. */
export const refusedScript = (): string => `(function () { var g = window.__hoikeGuard; return g && g.refused ? g.refused() : '[]'; })()`;

/** The sites the document, a page of the sign-in, was not let send to because the recipe doesn't name them, as a JSON list of origins. */
export const unlistedSitesScript = (): string => `(function () { var g = window.__hoikeGuard; return g && g.unlisted ? g.unlisted() : '[]'; })()`;

/** Answers `PROVIDER` on a page of the recipe's sign-in site. */
export const signInWhereScript = (): string => `(function () { var g = window.__hoikeGuard; return g && g.where ? g.where() : 'no guard'; })()`;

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
    const j = JSON.parse(text) as { m?: unknown; p?: unknown; r?: unknown; w?: unknown; o?: unknown; h?: unknown };
    if (typeof j.m !== 'string' || typeof j.p !== 'string' || (j.r !== 'read-only' && j.r !== 'denied')) return undefined;
    return {
      method: j.m.toUpperCase().slice(0, 10), path: j.p.slice(0, 300), reason: j.r, why: typeof j.w === 'string' ? j.w.slice(0, 200) : 'blocked',
      ...(typeof j.h === 'string' ? { site: j.h.slice(0, 300) } : {}),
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

/** A POST the guard let through because it is a GraphQL call with queries only. */
export interface KnownReadLine { method: string; path: string }

/** The guard's line for such a call (the text after the marker), or undefined for any other line. */
export function parseKnownReadLine(text: string): KnownReadLine | undefined {
  try {
    const j = JSON.parse(text) as { g?: unknown; m?: unknown; p?: unknown };
    return j.g === 1 && typeof j.m === 'string' && typeof j.p === 'string' ? { method: j.m.toUpperCase().slice(0, 10), path: j.p.slice(0, 2_000) } : undefined;
  } catch {
    return undefined;
  }
}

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
export const blockedKey = (b: BlockedWrite): string => `${b.method} ${b.site ?? ''}${b.path} ${b.reason} ${b.onOpen === true ? 'open' : ''}`;

/** The request guard as an init-script part: first in the script, before any page script (F-17), and its lines are taken out of the console. */
export function requestGuardPart(spec: RequestGuardSpec, signInKey?: string): InitScriptPart {
  return {
    name: 'request-guard',
    version: '15',
    order: 0,
    required: true,
    appliesTo: () => true,
    source: () => requestGuardScript(spec, signInKey),
    consolePrefix: BLOCKED_MARKER,
    readLine: (text): InitScriptEvent | undefined => {
      const data = parseBlockedLine(text);
      if (data !== undefined) return { part: 'request-guard', kind: 'blocked', data };
      const read = parseKnownReadLine(text);
      if (read !== undefined) return { part: 'request-guard', kind: 'known-read', data: read };
      const form = parseNewTabForm(text);
      if (form !== undefined) return { part: 'request-guard', kind: 'new-tab-form', data: form };
      const canceled = parseNewTabFormCanceled(text);
      return canceled === undefined ? undefined : { part: 'request-guard', kind: 'new-tab-form-canceled', data: canceled };
    },
  };
}
