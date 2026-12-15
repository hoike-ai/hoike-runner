import type { DialogAnswer, NativeDialogRecord } from '../../control/types.js';
import { NATIVE_DIALOG_TYPES } from '../../control/types.js';
import { redactText } from '../../replay/scrub.js';
import type { InitScriptEvent, InitScriptPart } from './init-script-part.js';

// The dialog shim (layer 1). A native `alert`, `confirm`, `prompt` or `print` call blocks the page's thread, and with it every
// browser command that needs the page: on agent-browser 0.27.0 a `confirm()` opened by a click leaves the daemon inside that click, answering nothing
// (not `dialog status`, not `dialog dismiss`, not `close`) until the command times out. So the shim answers every call itself, at once and
// synchronously, from a policy, and reports it as one `[hoike-dialog]` console line that the driver reads back (and removes from the console):
//
//   alert    -> accepted (there is nothing to decide)             confirm -> dismissed, unless the step says `dialog: "accept"`
//   prompt   -> dismissed (null), unless the step accepts it      print   -> nothing happens
//   beforeunload -> the page's handlers run on a stand-in event, so Chrome never has a prompt to show; left
//
// A browser that raises a dialog the shim never saw (a document the script did not run in, or a dialog the browser itself raises) is the watchdog's.

/** The console marker the shim reports through. */
export const DIALOG_MARKER = '[hoike-dialog] ';

/** The answers a shim line may carry, and the types it may name: anything else is not a line the shim wrote. */
const ANSWERS: ReadonlySet<string> = new Set<NativeDialogRecord['answer']>(['accept', 'dismiss', 'leave', 'none']);
const TYPES: ReadonlySet<string> = new Set(NATIVE_DIALOG_TYPES);

/** What the shim reads for confirm and prompt (the policy a step, a session or a journey sets). */
export interface ShimPolicy {
  confirm: 'accept' | 'dismiss';
  prompt: { accept: boolean; text?: string };
}

/** The policy a step's, session's or journey's `dialog` stands for. Absent or `"dismiss"`: dismiss both. */
export function shimPolicyOf(answer: DialogAnswer | undefined): ShimPolicy {
  if (answer === undefined || answer === 'dismiss') return { confirm: 'dismiss', prompt: { accept: false } };
  if (answer === 'accept') return { confirm: 'accept', prompt: { accept: true } };
  return { confirm: answer.accept ? 'accept' : 'dismiss', prompt: { accept: answer.accept, ...(answer.accept && answer.text !== undefined ? { text: answer.text } : {}) } };
}

/** True when the policy is the shim's built-in default, so nothing needs to be sent. */
export const isDefaultDialogAnswer = (answer: DialogAnswer | undefined): boolean => answer === undefined || answer === 'dismiss' || (typeof answer === 'object' && !answer.accept);

const LINE_SEP = new RegExp(String.fromCharCode(0x2028), 'g');
const PARA_SEP = new RegExp(String.fromCharCode(0x2029), 'g');

/** The script that sets the policy in the current document (`'set'`), or `'no shim'` when the document has none. */
export function dialogPolicyScript(answer: DialogAnswer | undefined): string {
  const json = JSON.stringify(shimPolicyOf(answer)).replace(LINE_SEP, '\\u2028').replace(PARA_SEP, '\\u2029'); // U+2028 and U+2029 end a line in script source
  return `(function () { var d = window.__hoikeDialog; return d ? d.set(${json}) : 'no shim'; })()`;
}

/** The shim's script: an immediately-invoked function with no top-level declaration, installed once per document. */
export function dialogShimSource(): string {
  return `(function () {
  var w = window;
  if (w.__hoikeDialog) return 'present';
  var MARK = ${JSON.stringify(DIALOG_MARKER)};
  var LOG_CAP = 100;
  var logged = 0;
  var policy = { confirm: 'dismiss', prompt: { accept: false } };
  // The real console method, taken now (before any page script) so a page that replaces console.info cannot silence the report.
  var say = null;
  try { say = w.console.info.bind(w.console); } catch (e) { say = null; }
  function cut(v) { try { return String(v === undefined || v === null ? '' : v).slice(0, 200); } catch (e) { return ''; } }
  function record(type, message, answer, given) {
    if (logged >= LOG_CAP) return;
    logged++;
    var line = { t: type, m: cut(message), a: answer };
    if (given) line.x = 1; // that an answer was typed in, never what it was
    try { if (say) say(MARK + JSON.stringify(line)); } catch (e) { /* nothing to report to */ }
  }
  w.alert = function (message) { record('alert', message, 'none'); };
  w.confirm = function (message) { var yes = policy.confirm === 'accept'; record('confirm', message, yes ? 'accept' : 'dismiss'); return yes; };
  w.prompt = function (message, dflt) {
    var p = policy.prompt;
    if (!p.accept) { record('prompt', message, 'dismiss'); return null; }
    var given = typeof p.text === 'string';
    var value = given ? p.text : (dflt === undefined || dflt === null ? '' : cut(dflt));
    record('prompt', message, 'accept', given);
    return value;
  };
  w.print = function () { record('print', '', 'none'); };
  // beforeunload: the page's handlers still run (they may save a draft), but on a stand-in event, so the real event is never prevented and Chrome has no
  // "Leave site?" prompt to show. A handler that asked for the prompt is reported once, as left.
  function run(fn, ev, viaProperty) {
    var rv = '';
    var prevented = false;
    var proxy;
    try {
      proxy = new Proxy(ev, {
        get: function (t, k) {
          if (k === 'preventDefault') return function () { prevented = true; };
          if (k === 'returnValue') return rv;
          if (k === 'defaultPrevented') return prevented;
          var v = t[k];
          return typeof v === 'function' ? v.bind(t) : v;
        },
        set: function (t, k, v) { if (k === 'returnValue') rv = v; return true; }
      });
    } catch (e) { return; }
    var ret;
    try {
      ret = typeof fn === 'function' ? fn.call(w, proxy) : (fn && typeof fn.handleEvent === 'function' ? fn.handleEvent(proxy) : undefined);
    } finally {
      var asked = prevented || (rv !== '' && rv !== undefined && rv !== null && rv !== false) || (viaProperty && ret !== undefined && ret !== null);
      if (asked) record('beforeunload', typeof rv === 'string' && rv !== '' ? rv : (typeof ret === 'string' ? ret : ''), 'leave');
    }
  }
  var wrapped = new WeakMap();
  var realAdd = w.addEventListener;
  var realRemove = w.removeEventListener;
  if (typeof realAdd === 'function') {
    w.addEventListener = function (type, fn, opts) {
      if (type === 'beforeunload' && fn) {
        var wrap = wrapped.get(fn);
        if (!wrap) { wrap = function (ev) { run(fn, ev, false); }; wrapped.set(fn, wrap); }
        return realAdd.call(this, type, wrap, opts);
      }
      return realAdd.apply(this, arguments);
    };
    if (typeof realRemove === 'function') {
      w.removeEventListener = function (type, fn, opts) {
        if (type === 'beforeunload' && fn && wrapped.get(fn)) return realRemove.call(this, type, wrapped.get(fn), opts);
        return realRemove.apply(this, arguments);
      };
    }
    var onbu = null;
    try {
      Object.defineProperty(w, 'onbeforeunload', { configurable: true, enumerable: true, get: function () { return onbu; }, set: function (fn) { onbu = typeof fn === 'function' ? fn : null; } });
      realAdd.call(w, 'beforeunload', function (ev) { if (onbu) run(onbu, ev, true); });
    } catch (e) { /* a page that already owns the property keeps it */ }
  }
  function set(p) {
    if (!p || typeof p !== 'object') { policy = { confirm: 'dismiss', prompt: { accept: false } }; return 'set'; }
    var pr = p.prompt || {};
    policy = { confirm: p.confirm === 'accept' ? 'accept' : 'dismiss', prompt: { accept: !!pr.accept, text: typeof pr.text === 'string' ? pr.text : undefined } };
    return 'set';
  }
  Object.defineProperty(w, '__hoikeDialog', { value: Object.freeze({ set: set }), enumerable: false, configurable: false, writable: false });
  return 'installed';
})()`;
}

const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/g;
const PHONE = /(?<![\w.])\+?\d[\d\s().-]{7,}\d(?!\w)/g;

/**
 * A dialog's words, scrubbed for the record: credentials and long tokens as every console text is, and then the personal details a confirm often names ("Remove
 * ruth@example.com from the group?"): an email address becomes `[email]` and a number of nine digits or more becomes `[phone]`. A date is not a phone number.
 */
export function scrubDialogText(text: string): string {
  const masked = text.replace(EMAIL, '[email]').replace(PHONE, (m) => (m.replace(/\D/g, '').length >= 9 ? '[phone]' : m));
  return redactText(masked, 200);
}

/** One `[hoike-dialog]` line (the text after the marker) as a record, scrubbed, or undefined for a line the shim did not write. */
export function parseDialogLine(text: string): NativeDialogRecord | undefined {
  try {
    const j = JSON.parse(text) as { t?: unknown; m?: unknown; a?: unknown; x?: unknown };
    if (typeof j.t !== 'string' || !TYPES.has(j.t) || typeof j.a !== 'string' || !ANSWERS.has(j.a)) return undefined;
    return {
      type: j.t as NativeDialogRecord['type'],
      message: typeof j.m === 'string' ? scrubDialogText(j.m) : '',
      answer: j.a as NativeDialogRecord['answer'],
      ...(j.x === 1 ? { answered: true as const } : {}),
    };
  } catch {
    return undefined;
  }
}

/** The dialog shim as an init-script part. It goes after the request guard and before the observers. */
export const dialogShimPart: InitScriptPart = {
  name: 'dialog-shim',
  version: '1',
  order: 10,
  required: true,
  appliesTo: () => true,
  source: dialogShimSource,
  consolePrefix: DIALOG_MARKER,
  readLine: (text): InitScriptEvent | undefined => {
    const data = parseDialogLine(text);
    return data === undefined ? undefined : { part: 'dialog-shim', kind: 'dialog', data };
  },
};
