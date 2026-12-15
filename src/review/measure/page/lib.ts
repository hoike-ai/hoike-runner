// The measurement bundle's in-page code. It is plain JavaScript held as text, because it runs in the page, not here: a TypeScript function
// stringified by `toString()` would carry the build tool's helpers (`__name`) into a page that has none. Each module is a string; `../bundle.ts`
// joins them with axe-core and hashes the result into the bundle's version. No template literal or `${` appears inside, so the text needs no escaping.
//
// Rules for this code: it reads the page and never changes it (no node is added or removed, no attribute or style is set, no focus or scroll moves);
// it uses no network; every check is wrapped so one failure is reported as `incomplete` and the others still run; every list it returns is capped.

export const PAGE_LIB = String.raw`
var W = window;
var D = document;
function nowMs() { return W.performance.now(); }
// The time box: everything the bundle does, not only axe-core, stops at a deadline. A loop asks \`stop()\` every few elements; it answers true once the
// deadline has passed and remembers that the check in progress was cut short (\`PARTIAL\`), so the answer says "partial" instead of passing a check that did not finish.
var DEADLINE = Infinity;
var PARTIAL = false;
function setDeadline(t) { DEADLINE = t; }
function expired() { return nowMs() > DEADLINE; }
function stop() { if (nowMs() > DEADLINE) { PARTIAL = true; return true; } return false; }
function round1(v) { return Math.round(v * 10) / 10; }
function clip(s, n) { s = String(s == null ? '' : s).replace(/\s+/g, ' ').trim(); return s.length > n ? s.slice(0, n - 1) + '…' : s; }
function docBox(r) { return { x: round1(r.left + W.scrollX), y: round1(r.top + W.scrollY), w: round1(r.width), h: round1(r.height) }; }
function visible(el) {
  if (!el || el.nodeType !== 1) return false;
  if (typeof el.checkVisibility === 'function') {
    try { if (!el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) return false; } catch (e) { /* fall through */ }
  } else {
    var cs0 = W.getComputedStyle(el);
    if (cs0.display === 'none' || cs0.visibility === 'hidden') return false;
  }
  var r = el.getBoundingClientRect();
  return r.width > 0 && r.height > 0;
}
var TAG_ROLES = { a: 'link', button: 'button', select: 'combobox', textarea: 'textbox', summary: 'button', nav: 'navigation', main: 'main', header: 'banner', footer: 'contentinfo', aside: 'complementary', form: 'form', ul: 'list', ol: 'list', li: 'listitem', table: 'table', img: 'img', h1: 'heading', h2: 'heading', h3: 'heading', h4: 'heading', h5: 'heading', h6: 'heading', dialog: 'dialog', hr: 'separator', section: 'region', article: 'article' };
var INPUT_ROLES = { button: 'button', submit: 'button', reset: 'button', image: 'button', checkbox: 'checkbox', radio: 'radio', range: 'slider', search: 'searchbox', email: 'textbox', tel: 'textbox', url: 'textbox', text: 'textbox', password: 'textbox', number: 'spinbutton', date: 'textbox', time: 'textbox', file: 'button' };
function roleOf(el) {
  var explicit = el.getAttribute('role');
  if (explicit) return explicit.split(/\s+/)[0];
  var tag = el.tagName.toLowerCase();
  if (tag === 'input') return INPUT_ROLES[(el.getAttribute('type') || 'text').toLowerCase()] || 'textbox';
  if (tag === 'a' && !el.hasAttribute('href')) return 'generic';
  return TAG_ROLES[tag] || 'generic';
}
function textOf(el) { return clip(el.innerText || el.textContent || '', 200); }
function nameOf(el) {
  var s = el.getAttribute('aria-label');
  if (s && s.trim()) return clip(s, 200);
  var by = el.getAttribute('aria-labelledby');
  if (by) {
    var parts = by.split(/\s+/).map(function (id) { var n = D.getElementById(id); return n ? (n.innerText || n.textContent || '') : ''; }).join(' ');
    if (parts.trim()) return clip(parts, 200);
  }
  var tag = el.tagName.toLowerCase();
  if (tag === 'input') {
    var t = (el.getAttribute('type') || 'text').toLowerCase();
    if (t === 'button' || t === 'submit' || t === 'reset') return clip(el.value || t, 200);
    if (el.labels && el.labels.length) return clip(el.labels[0].innerText || el.labels[0].textContent || '', 200);
    return clip(el.getAttribute('placeholder') || el.getAttribute('title') || '', 200);
  }
  if (tag === 'select' || tag === 'textarea') {
    if (el.labels && el.labels.length) return clip(el.labels[0].innerText || el.labels[0].textContent || '', 200);
    return clip(el.getAttribute('title') || '', 200);
  }
  if (tag === 'img') return clip(el.getAttribute('alt') || el.getAttribute('title') || '', 200);
  var txt = textOf(el);
  if (txt) return txt;
  var img = el.querySelector('img[alt],svg title,[aria-label]');
  if (img) return clip(img.getAttribute('alt') || img.getAttribute('aria-label') || img.textContent || '', 200);
  return clip(el.getAttribute('title') || '', 200);
}
function landmarkOf(el) {
  var cur = el;
  while (cur && cur.nodeType === 1) {
    var role = roleOf(cur);
    if (role === 'main' || role === 'banner' || role === 'navigation' || role === 'contentinfo' || role === 'complementary' || role === 'dialog') return role;
    cur = cur.parentElement;
  }
  return '';
}
var ACTIONABLE = 'a[href],button,input:not([type=hidden]),select,textarea,summary,[role=button],[role=link],[role=checkbox],[role=radio],[role=switch],[role=tab],[role=menuitem],[role=menuitemcheckbox],[role=menuitemradio],[role=option],[contenteditable=""],[contenteditable=true],[tabindex]:not([tabindex="-1"])';
function actionables() {
  var out = [];
  var all = D.querySelectorAll(ACTIONABLE);
  for (var i = 0; i < all.length && out.length < 600; i++) {
    if ((i & 31) === 0 && stop()) break;
    var el = all[i];
    if (el.disabled || el.getAttribute('aria-disabled') === 'true') continue;
    if (el.tagName === 'INPUT' && (el.getAttribute('type') || '').toLowerCase() === 'hidden') continue;
    if (!visible(el)) continue;
    out.push(el);
  }
  return out;
}
function hrefOf(el) {
  var h = el.getAttribute('href');
  if (!h) return '';
  try { var u = new URL(h, D.baseURI); return u.origin === W.location.origin ? u.pathname + u.search : u.origin + u.pathname; } catch (e) { return clip(h, 200); }
}
function item(check, outcome, el, parts) {
  var r = el ? el.getBoundingClientRect() : null;
  var o = { check: check, outcome: outcome };
  if (el) {
    o.role = roleOf(el);
    var n = nameOf(el);
    if (n) o.name = n;
    o.selector = selectorOf(el);
    var lm = landmarkOf(el);
    if (lm) o.landmark = lm;
    o.box = docBox(r);
  }
  for (var k in parts) o[k] = parts[k];
  return o;
}
`;

/** A short CSS path to an element. The loading tracker (an init script part) needs the same text, so it is one constant both use. */
export const PAGE_SELECTOR = String.raw`
function selectorOf(el) {
  var parts = [];
  var cur = el;
  var depth = 0;
  while (cur && cur.nodeType === 1 && cur !== D.documentElement && depth < 5) {
    var tag = cur.tagName.toLowerCase();
    if (cur.id && /^[A-Za-z][\w-]{0,40}$/.test(cur.id) && D.querySelectorAll('#' + cur.id).length === 1) { parts.unshift(tag + '#' + cur.id); break; }
    var idx = 1;
    var sib = cur;
    while ((sib = sib.previousElementSibling)) { if (sib.tagName === cur.tagName) idx++; }
    parts.unshift(tag + ':nth-of-type(' + idx + ')');
    cur = cur.parentElement;
    depth++;
  }
  return parts.join(' > ');
}
`;
