// What a compare capture runs in the page, beside `lib.ts`: `prepare` loads what loads late, `hold` stops what moves, and `measure` reads the layout list until two readings
// agree. Plain JavaScript held as text, for the reason `lib.ts` gives. Unlike the measurement bundle it does change the page: animations are ended or paused, and a style sheet
// hides the caret. `release` undoes what can be undone, because a journey goes on with its next step afterwards.

export const PAGE_COMPARE = String.raw`
function pause(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }
/** Whether the promise ended in time. */
function within(p, ms) { return Promise.race([p.then(function () { return true; }, function () { return true; }), pause(ms).then(function () { return false; })]); }
function toTop() { W.scrollTo({ top: 0, left: 0, behavior: 'instant' }); }
function sizeNow() {
  var de = D.documentElement;
  return { viewport: { w: de.clientWidth, h: W.innerHeight }, doc: { w: de.scrollWidth, h: de.scrollHeight } };
}

// Fonts first (they move text), then one scroll down so that what loads when it comes into view does, then the pictures that started to load, and back to the top.
async function prepare(opts) {
  var from = [Math.round(W.scrollX), Math.round(W.scrollY)];
  var fonts = D.fonts ? await within(D.fonts.ready, opts.fontsMs) : true;
  var vh = Math.max(1, W.innerHeight);
  for (var i = 0; i < opts.steps; i++) {
    var bottom = D.documentElement.scrollHeight - vh;
    var y = Math.min(Math.round(i * 0.9 * vh), bottom);
    if (y > 0 || i === 0) W.scrollTo({ top: Math.max(0, y), left: 0, behavior: 'instant' });
    await pause(opts.stepMs);
    if (y >= bottom) break;
  }
  var depth = opts.steps * vh;
  var waiting = Array.prototype.filter.call(D.images, function (img) {
    return !img.complete && img.getClientRects().length > 0 && img.getBoundingClientRect().top + W.scrollY < depth;
  });
  var images = await within(Promise.all(waiting.map(function (img) {
    return new Promise(function (r) { img.addEventListener('load', r, { once: true }); img.addEventListener('error', r, { once: true }); });
  })), opts.imagesMs);
  if (fonts && D.fonts) fonts = await within(D.fonts.ready, opts.fontsMs);
  toTop();
  return Object.assign({ from: from, fonts: fonts, images: images }, sizeNow());
}

var held = [];
var sheets = [];
// An animation with an end is taken to it: switched off instead, something that fades in would stay invisible. One without an end is paused at its start, the same place each time.
function hold() {
  var all = typeof D.getAnimations === 'function' ? D.getAnimations() : [];
  for (var i = 0; i < all.length; i++) {
    var a = all[i];
    try {
      if (a.timeline !== D.timeline || (a.playState !== 'running' && !a.pending)) continue;
      var t = a.effect ? a.effect.getComputedTiming() : null;
      if (t && t.endTime === Infinity) { a.pause(); a.currentTime = t.delay || 0; if (held.indexOf(a) < 0) held.push(a); }
      else a.finish();
    } catch (e) { /* it ended meanwhile, or cannot be ended: the readings say whether the page holds still */ }
  }
}
// A constructed sheet, not a style element: the page's content rules may refuse one, and an added element could match the page's own selectors.
function hideCaret() {
  for (var root = D; root; root = root.activeElement ? root.activeElement.shadowRoot : null) {
    try {
      var s = new CSSStyleSheet();
      s.replaceSync('* { caret-color: transparent !important; }');
      root.adoptedStyleSheets = Array.prototype.slice.call(root.adoptedStyleSheets).concat([s]);
      sheets.push([root, s]);
    } catch (e) { return; }
  }
}
function release() {
  sheets.forEach(function (x) { x[0].adoptedStyleSheets = Array.prototype.filter.call(x[0].adoptedStyleSheets, function (s) { return s !== x[1]; }); });
  held.forEach(function (a) { try { a.play(); } catch (e) { /* its element is gone */ } });
  sheets = []; held = [];
}

function setOf(list) { var o = Object.create(null); list.split(' ').forEach(function (k) { o[k] = true; }); return o; }
var LANDMARKS = setOf('banner navigation main contentinfo complementary region form search dialog alertdialog');
/** Roles that are named by the words in them. Any other is named by its label alone: the words of a list or a table are those of its items. */
var WORDED = setOf('text button link heading cell gridcell columnheader rowheader tab menuitem menuitemcheckbox menuitemradio option switch checkbox radio tooltip');
/** Nothing inside these is an item of its own. */
var LEAVES = setOf('INPUT SELECT TEXTAREA IMG SVG VIDEO CANVAS IFRAME OBJECT EMBED PROGRESS METER');
var UNSEEN = setOf('SCRIPT STYLE NOSCRIPT TEMPLATE LINK META HEAD TITLE');
var MORE_ROLES = { TR: 'row', TD: 'cell', TH: 'columnheader', SVG: 'img', VIDEO: 'video', CANVAS: 'canvas', IFRAME: 'iframe', FIELDSET: 'group', PROGRESS: 'progressbar', METER: 'meter' };
var TYPED = 'textarea,select,[contenteditable=""],[contenteditable=true],[contenteditable=plaintext-only]';

function squash(s) { return String(s == null ? '' : s).replace(/\s+/g, ' ').trim(); }
/** Longer than what is kept, so that a secret which runs past the end is still whole when it is looked for. */
function cutWords(s) { return squash(s).slice(0, 600); }
/** The words a person reads in an element, without what was typed into a field. */
function wordNodes(el) {
  var out = [];
  var walker = D.createTreeWalker(el, NodeFilter.SHOW_TEXT, null);
  var n;
  while ((n = walker.nextNode()) && out.length < 80) {
    var p = n.parentElement;
    if (!p || !/\S/.test(n.nodeValue) || UNSEEN[p.tagName] || p.closest(TYPED)) continue;
    if (typeof p.checkVisibility === 'function' && !p.checkVisibility({ checkVisibilityCSS: true })) continue;
    out.push(n);
  }
  return out;
}
function wordsOf(nodes) { return cutWords(nodes.map(function (n) { return n.nodeValue; }).join(' ')); }
function labelOf(el) {
  var s = squash(el.getAttribute('aria-label'));
  if (s) return cutWords(s);
  var by = el.getAttribute('aria-labelledby');
  if (!by) return '';
  return cutWords(by.split(/\s+/).map(function (id) { var n = D.getElementById(id); return n ? wordsOf(wordNodes(n)) : ''; }).join(' '));
}
function fieldName(el, tag) {
  var type = (el.getAttribute('type') || 'text').toLowerCase();
  if (tag === 'INPUT' && (type === 'submit' || type === 'button' || type === 'reset')) return cutWords(el.value || type);
  if (el.labels && el.labels.length) return wordsOf(wordNodes(el.labels[0]));
  return cutWords(el.getAttribute('placeholder') || el.getAttribute('title') || el.getAttribute('alt'));
}
function layoutRole(el, tag) {
  var explicit = squash(el.getAttribute('role')).split(' ')[0];
  if (explicit) return explicit === 'presentation' || explicit === 'none' ? 'generic' : explicit.slice(0, 40);
  if (el.isContentEditable) return 'textbox';
  if ((tag === 'HEADER' || tag === 'FOOTER') && el.parentElement && el.parentElement.closest('article,aside,main,nav,section')) return 'generic';
  if ((tag === 'SECTION' || tag === 'FORM') && !labelOf(el)) return 'generic';
  return MORE_ROLES[tag] || roleOf(el);
}
function hasOwnWords(el) {
  for (var c = el.firstChild; c; c = c.nextSibling) if (c.nodeType === 3 && /\S/.test(c.nodeValue)) return true;
  return false;
}
function clear(colour) { return colour === 'transparent' || /^rgba\(.*,\s*0\)$/.test(colour) || /\/\s*0\)$/.test(colour); }
function painted(cs) {
  if (!clear(cs.backgroundColor) || cs.backgroundImage !== 'none' || cs.boxShadow !== 'none') return true;
  return ['Top', 'Right', 'Bottom', 'Left'].some(function (s) { return cs['border' + s + 'Style'] !== 'none' && parseFloat(cs['border' + s + 'Width']) > 0 && !clear(cs['border' + s + 'Color']); });
}
/** The lines the words take: pieces whose middles share a line are one line. */
function linesOf(nodes) {
  var rects = [];
  var range = D.createRange();
  nodes.forEach(function (n) {
    range.selectNodeContents(n);
    Array.prototype.forEach.call(range.getClientRects(), function (r) { if (r.width > 0 && r.height > 0) rects.push(r); });
  });
  rects.sort(function (a, b) { return a.top - b.top; });
  var rows = [];
  rects.forEach(function (r) {
    var mid = r.top + r.height / 2;
    var row = rows.filter(function (x) { return mid >= x.top && mid <= x.bottom; })[0];
    if (row) row.bottom = Math.max(row.bottom, r.bottom); else rows.push({ top: r.top, bottom: r.bottom });
  });
  return rows.length;
}

/** The layout list, in document order. \`cut\`: there was more than \`limit\`. PARTIAL (lib): the time for one reading ran out. */
function layoutOf(limit) {
  var items = [];
  var cut = false;
  var seen = 0;
  // \`at\`: the closest item around, the closest landmark with the last heading in it, what pins it, and whether it is in a run of words that is an item already.
  function walk(el, at) {
    if (cut || PARTIAL || ((++seen & 15) === 0 && stop())) return;
    var tag = el.tagName.toUpperCase();
    if (UNSEEN[tag] || (tag === 'INPUT' && el.type === 'hidden')) return;
    var cs = W.getComputedStyle(el);
    if (cs.display === 'none' || parseFloat(cs.opacity) === 0) return;
    var r = el.getBoundingClientRect();
    var clips = cs.overflowX !== 'visible' || cs.overflowY !== 'visible';
    // Folded away, or there for screen readers only.
    if (cs.display !== 'contents' && clips && ((r.width <= 1 && r.height <= 1) || r.width < 1 || r.height < 1)) return;

    var pin = cs.position === 'fixed' || cs.position === 'sticky' ? cs.position : at.pin;
    var role = layoutRole(el, tag);
    var own = role === 'generic' && hasOwnWords(el);
    var paints = role === 'generic' && painted(cs);
    var inline = cs.display.indexOf('inline') === 0;
    if (role === 'generic') role = own ? 'text' : paints ? 'block' : '';
    if (at.run && inline && !paints && role === 'text') role = '';
    var leaf = LEAVES[tag] === true || el.isContentEditable;

    var next = { parent: at.parent, words: at.words, mark: at.mark, pin: pin, run: at.run && inline };
    var nodes = WORDED[role] && !leaf ? wordNodes(el) : [];
    var name = !role ? '' : labelOf(el) || (el.isContentEditable ? '' : tag === 'SVG' ? cutWords((el.querySelector('title') || {}).textContent) : leaf ? fieldName(el, tag) : wordsOf(nodes));
    // The label inside a button is the button.
    if (role === 'text' && !paints && name !== '' && name === at.words) role = '';
    if (role && r.width >= 1 && r.height >= 1 && cs.visibility === 'visible') {
      if (items.length >= limit) { cut = true; return; }
      var item = { role: role, box: docBox(r) };
      if (at.parent >= 0) item.parent = at.parent;
      if (name) item.name = name;
      if (at.mark.role) { item.landmark = { role: at.mark.role }; if (at.mark.name) item.landmark.name = at.mark.name; }
      if (at.mark.heading && role !== 'heading') item.heading = at.mark.heading;
      var lines = nodes.length > 0 ? linesOf(nodes) : 0;
      if (lines > 0) item.lines = lines;
      if (pin) item.pinned = pin;
      items.push(item);
      next.parent = items.length - 1;
      next.words = WORDED[role] ? name : '';
      next.run = WORDED[role] === true;
    }
    if (leaf) return;
    if (LANDMARKS[role]) next.mark = { role: role, name: name, heading: '' };
    if (role === 'heading' && name) at.mark.heading = name;
    if ((/auto|scroll/.test(cs.overflowY) && el.scrollHeight > el.clientHeight + 1) || (/auto|scroll/.test(cs.overflowX) && el.scrollWidth > el.clientWidth + 1)) next.pin = 'inner-scroll';
    var inside = el.shadowRoot ? el.shadowRoot.children : tag === 'SLOT' && el.assignedElements().length > 0 ? el.assignedElements() : el.children;
    for (var i = 0; i < inside.length; i++) walk(inside[i], next);
  }
  var top = { parent: -1, words: '', mark: { role: '', name: '', heading: '' }, pin: '', run: false };
  for (var i = 0; D.body && i < D.body.children.length; i++) walk(D.body.children[i], top);
  return { items: items, cut: cut };
}

async function measure(opts) {
  if (opts.freeze) { W.__hoikeCompare = { hold: hold, release: release }; hideCaret(); }
  var t0 = nowMs();
  var before;
  var settled = false;
  var got;
  var size;
  for (;;) {
    if (opts.freeze) hold();
    PARTIAL = false;
    setDeadline(nowMs() + opts.readingMs);
    got = layoutOf(opts.limit);
    size = sizeNow();
    var now = JSON.stringify([got.items, size]);
    if (now === before) { settled = true; break; }
    before = now;
    if (nowMs() - t0 >= opts.settleMs) break;
    await pause(opts.everyMs);
  }
  return Object.assign({ settled: settled, items: got.items, cut: got.cut, partial: PARTIAL }, size);
}
`;
