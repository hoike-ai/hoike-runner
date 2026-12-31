// What the field with the focus says it is, asked in the page. Imports nothing: `cli.ts` lets these scripts through by their exact text.

/** Autocomplete values of a password. A one-time code is a secret, and no password. */
export const PASSWORD_AUTOCOMPLETE = /\b(?:current-password|new-password)\b/i;

/**
 * `focused()`: the element with the focus, in whatever same-origin frame or open shadow root it is.
 * `isField(el)`: it takes text itself. The host of a closed shadow root doesn't: the field is out of a script's sight.
 * `release(el)`: takes the focus off such a host. agent-browser (0.45.1) types into the field behind it only when its own command moves the focus there, and refuses where it already is.
 */
export const FOCUSED_FIELD = `function focused() {
  var el = document.activeElement;
  for (var i = 0; el && i < 20; i++) {
    var inner = null;
    try { inner = el.shadowRoot ? el.shadowRoot.activeElement : el.contentDocument ? el.contentDocument.activeElement : null; } catch (e) { /* another site's frame */ }
    if (!inner) break;
    el = inner;
  }
  return el;
}
function isField(el) { return !!el && (/^(input|textarea|select)$/i.test(el.tagName) || el.isContentEditable === true); }
function release(el) { if (el && el !== document.body && !isField(el) && el.blur) el.blur(); }
function isPassword(el) { return el.type === 'password' || ${String(PASSWORD_AUTOCOMPLETE)}.test(el.getAttribute('autocomplete') || ''); }`;

const probe = (refuses: string): string => `(function () {
${FOCUSED_FIELD}
  var el = focused();
  if (${refuses}) throw new Error('hoike: not a password field');
  release(el);
  return true;
})()`;

/**
 * Run just before a password is typed, in the same batch: it throws unless the field with the focus is a password field. `seen`: a script saw before that it is one. `asked`: a script
 * couldn't see the field, and the browser was asked instead; then only a field a script does see, and that is no password field, is refused.
 */
export const PASSWORD_PROBES = {
  seen: probe('!isField(el) || !isPassword(el)'),
  asked: probe('isField(el) && !isPassword(el)'),
} as const;
export const isPasswordProbe = (script: string): boolean => Object.values<string>(PASSWORD_PROBES).includes(script);
