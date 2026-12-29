import type { BrowserDriver } from '../core/driver.js';
import { RunnerSaid } from '../core/runner-said.js';
import { forwardOptional } from '../medium/browser/forward.js';
import { checkRaw } from '../steps/raw.js';
import { SECRET_AUTOCOMPLETE } from '../steps/secret-field.js';

// What `run_script` and `raw_command` meet that no other step does. Neither can be judged by reading it, so two things are done around it:
//   - the network is frozen before the first one that could ask for an address (`network-fence.ts`);
//   - none runs, and no raw read does, while the page holds a filled password or code field. A script can send a value on in a hundred shapes, so looking for it in the answer is not
//     enough: the script must not meet it. Hoʻike's own small program looks, in the page, and answers one word. The value never leaves the page.
// A page that cannot be looked at counts as holding one.

/**
 * Is there a filled secret field anywhere a script here could reach: this document, the documents above it and the one that opened it, their same-origin frames, and open shadow
 * roots. A frame of another origin cannot be read from here, and no script here can read it either (`raw frame` moves both into it).
 */
export const SECRET_FIELD_PROBE = `(function () {
  var secret = ${String(SECRET_AUTOCOMPLETE)};
  var seen = [];
  function holds(root) {
    if (!root || seen.indexOf(root) >= 0) return false;
    seen.push(root);
    var all = root.querySelectorAll('*');
    for (var i = 0; i < all.length; i++) {
      var el = all[i];
      if (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA') {
        if ((String(el.type).toLowerCase() === 'password' || secret.test(el.getAttribute('autocomplete') || '')) && el.value !== '') return true;
      }
      if (el.shadowRoot && holds(el.shadowRoot)) return true;
      if (el.tagName === 'IFRAME' || el.tagName === 'FRAME') {
        var inner = null;
        try { inner = el.contentDocument; } catch (e) { /* another origin */ }
        if (inner && holds(inner)) return true;
      }
    }
    return false;
  }
  function documentOf(w) { try { return w ? w.document : null; } catch (e) { return null; } }
  var w = window;
  for (var up = 0; up < 20; up++) {
    if (holds(documentOf(w)) || holds(documentOf(w.opener))) return 'filled';
    var parent = w.parent;
    if (!parent || parent === w || !documentOf(parent)) break;
    w = parent;
  }
  return 'empty';
})()`;

/** Raw verbs that act like a hand on the page: they answer with no content of it. */
const HANDS: ReadonlySet<string> = new Set(['click', 'dblclick', 'hover', 'focus', 'fill', 'type', 'press', 'keydown', 'keyup', 'keyboard', 'mouse', 'scroll', 'scrollintoview', 'select', 'check', 'uncheck', 'drag', 'open', 'goto', 'navigate', 'back', 'forward', 'reload', 'tab', 'frame', 'is', 'highlight']);
const HANDS_OF_FIND: ReadonlySet<string> = new Set(['click', 'fill', 'type', 'hover', 'focus', 'check', 'uncheck']);
const PLAIN_GETS: ReadonlySet<string> = new Set(['url', 'title', 'count', 'box']);
const PLAIN_WAIT_FLAGS: ReadonlySet<string> = new Set(['--text', '--url', '--load', '--timeout', '--state']);

/** `hand`: acts, and says nothing of the page. `read`: says something of it. `program`: runs code in it, or may. Anything not known is a program. */
export function rawNature(argv: readonly string[]): 'hand' | 'read' | 'program' {
  const [verb = '', first = ''] = argv;
  if (HANDS.has(verb) || (verb === 'get' && PLAIN_GETS.has(first))) return 'hand';
  if (verb === 'find') return HANDS_OF_FIND.has(argv[first === 'nth' ? 4 : 3] ?? '') ? 'hand' : 'read';
  if (verb === 'wait') return argv.slice(1).every((a) => !a.startsWith('-') || PLAIN_WAIT_FLAGS.has(a)) ? 'hand' : 'program';
  const checked = checkRaw([...argv], {});
  return checked.ok && checked.readOnly ? 'read' : 'program';
}

const NOT_RUN = 'sensitive_field: the page has a password or code field that is filled in, so no script and no raw read runs on it. Finish or leave the form, or use a typed step';
const CANNOT_TELL = 'sensitive_field: Hoʻike could not tell whether the page holds a filled password field';

export function withScriptFence(inner: BrowserDriver, opts: { beforeProgram: () => void }): BrowserDriver {
  const look = async (): Promise<'filled' | 'empty' | 'unknown'> => {
    // A page that is just changing cannot answer for a moment.
    for (let tries = 0; tries < 3; tries++) {
      if (tries > 0) await new Promise((r) => setTimeout(r, 300));
      const [a] = await inner.reviewBatch?.([{ kind: 'eval', script: SECRET_FIELD_PROBE }]).catch(() => []) ?? [];
      if (a?.ok === true && (a.value === 'filled' || a.value === 'empty')) return a.value;
    }
    return 'unknown';
  };
  const fenced = async <T>(program: boolean, run: () => Promise<T>): Promise<T> => {
    const before = await look();
    if (before !== 'empty') throw new RunnerSaid(before === 'filled' ? `${NOT_RUN}.` : `${CANNOT_TELL}, so nothing was run.`);
    if (program) opts.beforeProgram();
    let answer: { value: T } | { error: unknown };
    try { answer = { value: await run() }; } catch (error) { answer = { error }; }
    // The field may have been filled while it ran, so what it says is kept only if the page is still free of one. An error is an answer too.
    const after = await look();
    if (after !== 'empty') throw new RunnerSaid(after === 'filled' ? 'sensitive_field: a password or code field was filled in while this ran, so its answer was withheld.' : `${CANNOT_TELL} after this ran, so its answer was withheld.`);
    if ('error' in answer) throw answer.error;
    return answer.value;
  };
  return {
    open: (url) => inner.open(url),
    applyAuth: (state) => inner.applyAuth(state),
    snapshot: (o) => inner.snapshot(o),
    dispatch: (event) => inner.dispatch(event),
    close: () => inner.close(),
    ...forwardOptional(inner),
    ...(inner.evalScript ? { evalScript: (js: string) => fenced(true, () => inner.evalScript!(js)) } : {}),
    ...(inner.raw
      ? {
          raw: async (argv: string[]) => {
            const nature = rawNature(argv);
            return nature === 'hand' ? inner.raw!(argv) : fenced(nature === 'program', () => inner.raw!(argv));
          },
        }
      : {}),
  };
}
