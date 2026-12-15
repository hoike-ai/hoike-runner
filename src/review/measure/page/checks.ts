// The Hoʻike DOM checks of the spec's "Checks" table that have no engine, as in-page JavaScript. Each returns a list of items
// `{ check, outcome, role?, name?, selector?, box?, value?, threshold?, summary }`; the server adds the requirements, fingerprint and identity.
// Thresholds are the rubric's (`rubric/checks.json`, passed in `opts.thresholds`) with the defaults below.

export const PAGE_CHECKS = String.raw`
var DEFAULTS = { failBelowPx: 24, signalBelowPxIos: 44, signalBelowPxAndroid: 48, minPx: 16, minMaxScale: 2, signalDepth: 2, candidateDepth: 3, minChars: 60, maxChars: 70, paragraphMinChars: 200, uppercaseMaxPx: 12, candidateAbove: 1, signalAfterMs: 10000, failAfterMs: 30000 };
function th(opts, name) { var t = opts && opts.thresholds; return t && typeof t[name] === 'number' ? t[name] : DEFAULTS[name]; }
function lum(rgb) {
  var c = rgb.map(function (v) { v = v / 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); });
  return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
}
function parseColour(s) {
  var m = /rgba?\(([^)]+)\)/.exec(s || '');
  if (!m) return null;
  var p = m[1].split(/[ ,\/]+/).filter(Boolean).map(Number);
  if (p.length < 3) return null;
  return { r: p[0], g: p[1], b: p[2], a: p.length > 3 ? p[3] : 1 };
}
function circlesIntersect(a, b) { var dx = a.cx - b.cx, dy = a.cy - b.cy; return Math.sqrt(dx * dx + dy * dy) < 24; }
function circleHitsBox(c, r) {
  var x = Math.max(r.left, Math.min(c.cx, r.right)), y = Math.max(r.top, Math.min(c.cy, r.bottom));
  var dx = c.cx - x, dy = c.cy - y;
  return dx * dx + dy * dy < 144;
}
function isInlineInText(el) {
  var cs = W.getComputedStyle(el);
  if (cs.display !== 'inline') return false;
  var p = el.parentElement;
  if (!p) return false;
  var own = 0;
  for (var n = p.firstChild; n; n = n.nextSibling) { if (n.nodeType === 3 && n.nodeValue.trim().length > 0) own += n.nodeValue.trim().length; }
  return own >= 10;
}

// ---- hk:target-size (WCAG 2.5.8, with the 44 and 48 comfort lines) ----
function checkTargetSize(ctx) {
  if (ctx.deviceClass !== 'phone' && ctx.deviceClass !== 'tablet') return { skipped: 'target size is checked on touch devices' };
  var ua = W.navigator.userAgent;
  var ios = /iPhone|iPad|iPod/.test(ua);
  var comfort = ios ? th(ctx.opts, 'signalBelowPxIos') : th(ctx.opts, 'signalBelowPxAndroid');
  var floor = th(ctx.opts, 'failBelowPx');
  var els = actionables();
  var rects = els.map(function (el) { return el.getBoundingClientRect(); });
  var out = [];
  for (var i = 0; i < els.length; i++) {
    if ((i & 7) === 0 && stop()) break;
    var r = rects[i];
    var w = r.width, h = r.height;
    var small = w < floor || h < floor;
    var uncomfortable = w < comfort || h < comfort;
    if (!small && !uncomfortable) continue;
    if (small) {
      if (isInlineInText(els[i])) continue; // the inline exception
      var me = { cx: r.left + r.width / 2, cy: r.top + r.height / 2 };
      var clear = true;
      var nearest = 9999;
      for (var j = 0; j < els.length; j++) {
        if (j === i) continue;
        var o = rects[j];
        var ow = o.width, oh = o.height;
        var oc = { cx: o.left + o.width / 2, cy: o.top + o.height / 2 };
        var gap = Math.max(0, Math.max(r.left - o.right, o.left - r.right, r.top - o.bottom, o.top - r.bottom));
        if (gap < nearest) nearest = gap;
        var otherSmall = ow < floor || oh < floor;
        if (circleHitsBox(me, o) || (otherSmall && circlesIntersect(me, oc))) { clear = false; }
      }
      if (clear) {
        out.push(item('hk:target-size', 'signal', els[i], { value: { w: round1(w), h: round1(h), gapPx: round1(nearest), spacingException: true }, threshold: { min: floor, comfort: comfort }, summary: item_name(els[i]) + ' is ' + round1(w) + ' by ' + round1(h) + ' px, under 24, but its 24 px circle is clear of the other targets (WCAG 2.5.8 spacing exception).' }));
      } else {
        out.push(item('hk:target-size', 'fail', els[i], { value: { w: round1(w), h: round1(h), gapPx: round1(nearest) }, threshold: { min: floor, comfort: comfort }, summary: item_name(els[i]) + ' is ' + round1(w) + ' by ' + round1(h) + ' px: under 24 by 24 and too close to other targets (WCAG 2.5.8).' }));
      }
    } else {
      out.push(item('hk:target-size', 'signal', els[i], { value: { w: round1(w), h: round1(h) }, threshold: { min: floor, comfort: comfort }, summary: item_name(els[i]) + ' is ' + round1(w) + ' by ' + round1(h) + ' px, under the ' + comfort + ' px comfortable size for ' + (ios ? 'iOS' : 'Android') + '.' }));
    }
  }
  out.sort(function (a, b) { return (a.outcome === 'fail' ? 0 : 1) - (b.outcome === 'fail' ? 0 : 1) || a.box.w * a.box.h - b.box.w * b.box.h; });
  return { items: out.slice(0, 40), total: out.length, examined: els.length };
}
function item_name(el) { var n = nameOf(el); return roleOf(el) + (n ? ' "' + clip(n, 60) + '"' : ''); }

// ---- hk:input-font (inputs below 16 px make iOS Safari zoom the page) ----
function checkInputFont(ctx) {
  if (ctx.deviceClass !== 'phone' && ctx.deviceClass !== 'tablet') return { skipped: 'input zoom is a touch-device behaviour' };
  var min = th(ctx.opts, 'minPx');
  var els = D.querySelectorAll('input:not([type=hidden]):not([type=checkbox]):not([type=radio]):not([type=range]):not([type=button]):not([type=submit]):not([type=reset]):not([type=image]):not([type=file]),select,textarea,[contenteditable=""],[contenteditable=true]');
  var out = [];
  for (var i = 0; i < els.length && out.length < 40; i++) {
    if ((i & 15) === 0 && stop()) break;
    var el = els[i];
    if (!visible(el)) continue;
    var px = parseFloat(W.getComputedStyle(el).fontSize);
    if (px < min) out.push(item('hk:input-font', 'fail', el, { value: { fontPx: round1(px) }, threshold: { minPx: min }, summary: item_name(el) + ' is set at ' + round1(px) + ' px; below ' + min + ' px iOS Safari zooms the page when it is focused.' }));
  }
  return { items: out, examined: els.length };
}

// ---- hk:viewport-meta ----
function checkViewportMeta(ctx) {
  var m = D.querySelector('meta[name=viewport]');
  if (!m) return { items: [{ check: 'hk:viewport-meta', outcome: 'fail', value: { present: false }, summary: 'The page has no viewport meta tag.' }] };
  var content = (m.getAttribute('content') || '').toLowerCase();
  var kv = {};
  content.split(/[,;]/).forEach(function (p) { var i = p.indexOf('='); if (i > 0) kv[p.slice(0, i).trim()] = p.slice(i + 1).trim(); });
  var noZoom = kv['user-scalable'] === 'no' || kv['user-scalable'] === '0';
  var maxScale = kv['maximum-scale'] !== undefined ? parseFloat(kv['maximum-scale']) : null;
  var capped = maxScale !== null && !isNaN(maxScale) && maxScale < th(ctx.opts, 'minMaxScale');
  var noWidth = kv['width'] !== 'device-width';
  var problems = [];
  if (noZoom) problems.push('zoom is disabled (user-scalable=no)');
  if (capped) problems.push('maximum-scale is ' + maxScale + ', under ' + th(ctx.opts, 'minMaxScale'));
  if (noWidth) problems.push('width is not device-width');
  if (problems.length === 0) return { items: [], examined: 1 };
  return { items: [{ check: 'hk:viewport-meta', outcome: 'fail', selector: 'meta[name=viewport]', value: { content: clip(content, 200), zoomDisabled: noZoom || capped, widthNotDevice: noWidth }, threshold: { minMaxScale: th(ctx.opts, 'minMaxScale') }, summary: 'The viewport meta: ' + problems.join('; ') + '.' }], examined: 1 };
}

// ---- hk:reflow (no page-level horizontal scroll) ----
function inHScroller(el) {
  var cur = el.parentElement;
  while (cur && cur !== D.body && cur !== D.documentElement) {
    var ox = W.getComputedStyle(cur).overflowX;
    if (ox === 'auto' || ox === 'scroll' || ox === 'hidden' || ox === 'clip') return true;
    cur = cur.parentElement;
  }
  return false;
}
function checkReflow(ctx) {
  var de = D.documentElement;
  var cw = de.clientWidth;
  if (de.scrollWidth <= cw + 1) return { items: [], examined: 1, summaryValue: { scrollWidth: de.scrollWidth, clientWidth: cw } };
  var offenders = [];
  var all = D.body ? D.body.querySelectorAll('*') : [];
  for (var i = 0; i < all.length && i < 8000; i++) {
    if ((i & 63) === 0 && stop()) break;
    var el = all[i];
    var r = el.getBoundingClientRect();
    if (r.width <= 0 || r.right <= cw + 1) continue;
    if (W.getComputedStyle(el).position === 'fixed') continue;
    if (inHScroller(el)) continue;
    offenders.push({ el: el, right: r.right });
  }
  offenders.sort(function (a, b) { return b.right - a.right; });
  var items = [item('hk:reflow', 'fail', null, { value: { scrollWidth: de.scrollWidth, clientWidth: cw, offenders: offenders.slice(0, 5).map(function (o) { return { selector: selectorOf(o.el), right: round1(o.right) }; }) }, threshold: { clientWidth: cw }, summary: 'The page scrolls sideways: it is ' + de.scrollWidth + ' px wide in a ' + cw + ' px window.' })];
  if (offenders.length > 0) { var top = offenders[0].el; items[0].selector = selectorOf(top); items[0].role = roleOf(top); items[0].box = docBox(top.getBoundingClientRect()); var nm = nameOf(top); if (nm) items[0].name = nm; }
  return { items: items, examined: all.length };
}

// ---- hk:nesting (boxes inside boxes) ----
function boxStyle(cs) {
  var bw = parseFloat(cs.borderTopWidth) + parseFloat(cs.borderRightWidth) + parseFloat(cs.borderBottomWidth) + parseFloat(cs.borderLeftWidth);
  var bg = parseColour(cs.backgroundColor);
  var hasBg = bg && bg.a > 0.05;
  var hasBorder = bw > 0 && cs.borderTopStyle !== 'none';
  var hasShadow = cs.boxShadow && cs.boxShadow !== 'none';
  return { bg: hasBg ? cs.backgroundColor : '', border: hasBorder ? cs.borderTopColor + cs.borderTopWidth : '', shadow: hasShadow ? cs.boxShadow : '' };
}
function checkNesting(ctx) {
  var root = D.querySelector('main,[role=main]') || D.body;
  if (!root) return { items: [], examined: 0 };
  var best = { depth: 0, chain: [], el: null };
  var examined = 0;
  function isBox(el, parentSig) {
    var tag = el.tagName.toLowerCase();
    if (tag === 'button' || tag === 'input' || tag === 'select' || tag === 'textarea' || tag === 'img' || tag === 'svg' || tag === 'video' || tag === 'canvas' || tag === 'pre' || tag === 'code' || tag === 'a' && roleOf(el) === 'button') return false;
    var cs = W.getComputedStyle(el);
    var s = boxStyle(cs);
    var sig = s.bg + '|' + s.border + '|' + s.shadow;
    if (sig === '||') return false;
    return sig !== parentSig;
  }
  function walk(el, depth, parentSig, chain) {
    if (examined++ > 6000 || ((examined & 63) === 0 && stop())) return;
    var kids = el.children;
    for (var i = 0; i < kids.length; i++) {
      var k = kids[i];
      if (!visible(k)) continue;
      var box = false;
      var sig = parentSig;
      if (isBox(k, parentSig)) { box = true; var s = boxStyle(W.getComputedStyle(k)); sig = s.bg + '|' + s.border + '|' + s.shadow; }
      var d = depth + (box ? 1 : 0);
      var c = box ? chain.concat([k]) : chain;
      if (d > best.depth) { best = { depth: d, chain: c, el: k }; }
      walk(k, d, sig, c);
    }
  }
  walk(root, 0, '||', []);
  var sig = th(ctx.opts, 'signalDepth');
  var cand = th(ctx.opts, 'candidateDepth');
  if (best.depth < sig) return { items: [], examined: examined, summaryValue: { depth: best.depth } };
  var inner = best.chain[best.chain.length - 1];
  return { items: [item('hk:nesting', 'signal', inner, { value: { depth: best.depth, candidate: best.depth >= cand, path: best.chain.slice(0, 5).map(function (e) { return selectorOf(e); }) }, threshold: { signalDepth: sig, candidateDepth: cand }, summary: 'Boxes are nested ' + best.depth + ' deep in the main area' + (best.depth >= cand ? ' (a candidate for "no boxes inside boxes")' : '') + '.' })], examined: examined };
}

// ---- hk:reading-measure (characters per line of long paragraphs; desktop widths) ----
function checkReadingMeasure(ctx) {
  if (ctx.deviceClass !== 'laptop' && ctx.deviceClass !== 'desktop') return { skipped: 'reading measure is checked on laptop and desktop widths' };
  var min = th(ctx.opts, 'minChars'), max = th(ctx.opts, 'maxChars'), need = th(ctx.opts, 'paragraphMinChars');
  var ps = D.querySelectorAll('p,li,blockquote');
  var cv = D.createElement('canvas').getContext('2d');
  var out = [];
  for (var i = 0; i < ps.length && out.length < 20; i++) {
    if ((i & 7) === 0 && stop()) break;
    var el = ps[i];
    var txt = (el.innerText || '').trim();
    if (txt.length < need || !visible(el)) continue;
    var cs = W.getComputedStyle(el);
    cv.font = cs.fontStyle + ' ' + cs.fontWeight + ' ' + cs.fontSize + ' ' + cs.fontFamily;
    var sample = 'abcdefghijklmnopqrstuvwxyz ';
    var avg = cv.measureText(sample).width / sample.length;
    var inner = el.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight);
    if (!(avg > 0) || !(inner > 0)) continue;
    var chars = Math.round(inner / avg);
    if (chars > max + 15 || chars < min - 15) out.push(item('hk:reading-measure', 'signal', el, { value: { charsPerLine: chars, paragraphChars: txt.length }, threshold: { minChars: min, maxChars: max }, summary: 'A paragraph of ' + txt.length + ' characters runs about ' + chars + ' characters a line (the house measure is ' + min + ' to ' + max + ').' }));
  }
  return { items: out, examined: ps.length };
}

// ---- hk:clipped-text ----
function checkClippedText(ctx) {
  var out = [];
  var els = D.body ? D.body.querySelectorAll('*') : [];
  var seen = 0;
  for (var i = 0; i < els.length && seen < 6000 && out.length < 30; i++) {
    if ((i & 63) === 0 && stop()) break;
    var el = els[i];
    seen++;
    if (el.children.length > 3 || !(el.innerText || '').trim()) continue;
    var cs = W.getComputedStyle(el);
    var clips = cs.overflowX !== 'visible' || cs.overflowY !== 'visible' || cs.textOverflow === 'ellipsis';
    if (!clips) continue;
    var wide = el.scrollWidth > el.clientWidth + 1;
    var tall = el.scrollHeight > el.clientHeight + 1;
    if (!wide && !tall) continue;
    if (cs.overflowX === 'auto' || cs.overflowX === 'scroll' || cs.overflowY === 'auto' || cs.overflowY === 'scroll') continue;
    if (!visible(el)) continue;
    out.push(item('hk:clipped-text', 'signal', el, { value: { scrollWidth: el.scrollWidth, clientWidth: el.clientWidth, scrollHeight: el.scrollHeight, clientHeight: el.clientHeight, ellipsis: cs.textOverflow === 'ellipsis', lineClamp: !!(cs.webkitLineClamp && cs.webkitLineClamp !== 'none') }, summary: 'Text is cut off: ' + clip(el.innerText, 60) }));
  }
  return { items: out, examined: seen };
}

// ---- hk:names and hk:volatile-names ----
var GENERIC_NAMES = /^(click here|here|more|read more|learn more|link|button|click|this|tap here|go|details|info)$/i;
function canon(s) { return String(s).toLowerCase().replace(/[^a-z0-9À-￿]+/g, ' ').trim(); }
function checkNames(ctx) {
  var els = actionables();
  var byName = {};
  var out = [];
  for (var i = 0; i < els.length; i++) {
    if ((i & 15) === 0 && stop()) break;
    var el = els[i];
    var n = nameOf(el);
    var c = canon(n);
    if (!c) continue;
    if (GENERIC_NAMES.test(n.trim()) && out.length < 30) out.push(item('hk:names', 'signal', el, { value: { generic: true, name: clip(n, 60) }, summary: item_name(el) + ' has a name that says nothing about where it leads.' }));
    var dest = roleOf(el) === 'link' ? hrefOf(el) : '';
    var key = roleOf(el) + '|' + c;
    (byName[key] = byName[key] || []).push({ el: el, dest: dest });
  }
  Object.keys(byName).forEach(function (k) {
    var group = byName[k];
    if (group.length < 2 || out.length >= 30) return;
    var dests = {};
    group.forEach(function (g) { dests[g.dest || ('#' + selectorOf(g.el))] = true; });
    if (Object.keys(dests).length < 2) return;
    out.push(item('hk:names', 'signal', group[0].el, { value: { duplicateName: true, count: group.length, destinations: Object.keys(dests).slice(0, 4) }, summary: group.length + ' controls are all called "' + clip(nameOf(group[0].el), 60) + '" and lead to different places.' }));
  });
  return { items: out, examined: els.length };
}
var VOLATILE = /(\d{2,}|\b(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\b|\b[0-9a-f]{8,}\b|\b\d{1,2}:\d{2}\b)/i;
function checkVolatileNames(ctx) {
  var els = actionables();
  var lms = D.querySelectorAll('nav[aria-label],[role=navigation][aria-label],[role=region][aria-label],section[aria-label],main[aria-label]');
  var all = els.concat(Array.prototype.slice.call(lms).filter(visible));
  var out = [];
  for (var i = 0; i < all.length && out.length < 30; i++) {
    if ((i & 15) === 0 && stop()) break;
    var el = all[i];
    var n = el.getAttribute('aria-label') || nameOf(el);
    if (n && VOLATILE.test(n)) out.push(item('hk:volatile-names', 'signal', el, { value: { name: clip(n, 80) }, summary: item_name(el) + ' carries a count, date or id in its accessible name; screen readers repeat it and tests break on it.' }));
  }
  return { items: out, examined: all.length };
}

// ---- hk:dead-end and hk:empty-region ----
function checkDeadEnd(ctx) {
  var main = D.querySelector('main,[role=main]');
  var scope = main || D.body;
  if (!scope) return { items: [] };
  var acts = Array.prototype.slice.call(scope.querySelectorAll(ACTIONABLE), 0, 1500).filter(function (el) {
    if (!visible(el) || el.disabled) return false;
    var lm = landmarkOf(el);
    return !(lm === 'navigation' || lm === 'banner' || lm === 'contentinfo' || lm === 'complementary') || (main && lm === 'main');
  });
  var txt = (scope.innerText || '').slice(0, 4000);
  var err = /(not found|something went wrong|page (does not|doesn.t) exist|404|forbidden|no access|unauthorized|an error occurred)/i.test(txt);
  if (acts.length > 0) return { items: [], examined: acts.length };
  return { items: [item('hk:dead-end', 'signal', main, { value: { actions: 0, errorText: err, hasMain: !!main }, summary: err ? 'The main area shows an error and offers no action to go on.' : 'The main area has no action besides the navigation.' })] };
}
function checkEmptyRegion(ctx) {
  var els = D.querySelectorAll('ul,ol,table,[role=list],[role=grid],[role=feed],[role=table],[role=listbox]');
  var out = [];
  for (var i = 0; i < els.length && out.length < 20; i++) {
    if ((i & 7) === 0 && stop()) break;
    var el = els[i];
    if (!visible(el)) continue;
    var items = el.querySelectorAll('li,tr,[role=listitem],[role=row],[role=option],article');
    var tag = el.tagName.toLowerCase();
    var rows = tag === 'table' ? el.querySelectorAll('tbody tr').length : items.length;
    if (rows > 0) continue;
    var sib = el.parentElement ? (el.parentElement.innerText || '').replace(el.innerText || '', '').trim() : '';
    if (sib.length >= 12) continue; // the surrounding text may explain why it is empty
    out.push(item('hk:empty-region', 'signal', el, { value: { items: 0 }, summary: 'A ' + roleOf(el) + ' has no items and nothing explains why.' }));
  }
  return { items: out, examined: els.length };
}

// ---- hk:content-lint (Title Case, uppercase micro-labels) ----
function checkContentLint(ctx) {
  var out = [];
  var els = D.querySelectorAll('h1,h2,h3,h4,button,a[role=button],[role=button],label,th,[class*=eyebrow],[class*=label]');
  var small = th(ctx.opts, 'uppercaseMaxPx');
  for (var i = 0; i < els.length && out.length < 30; i++) {
    if ((i & 15) === 0 && stop()) break;
    var el = els[i];
    if (!visible(el)) continue;
    var t = (el.innerText || '').trim();
    if (!t || t.length > 80) continue;
    var cs = W.getComputedStyle(el);
    var px = parseFloat(cs.fontSize);
    var upper = cs.textTransform === 'uppercase' || (t === t.toUpperCase() && /[A-Z]{3,}/.test(t));
    if (upper && px <= small) { out.push(item('hk:content-lint', 'signal', el, { value: { kind: 'uppercase-micro-label', fontPx: round1(px), text: clip(t, 40) }, summary: 'An uppercase label at ' + round1(px) + ' px: "' + clip(t, 40) + '".' })); continue; }
    var words = t.split(/\s+/).filter(function (w) { return /[A-Za-z]/.test(w); });
    var tag = el.tagName.toLowerCase();
    if ((/^h[1-4]$/.test(tag) || roleOf(el) === 'button' || tag === 'button') && words.length >= 3) {
      var caps = words.filter(function (w) { return /^[A-Z]/.test(w); }).length;
      if (caps >= words.length - 0 && caps >= 3 && !(t === t.toUpperCase())) out.push(item('hk:content-lint', 'signal', el, { value: { kind: 'title-case', text: clip(t, 60) }, summary: 'Title Case where the house style is sentence case: "' + clip(t, 60) + '".' }));
    }
  }
  return { items: out, examined: els.length };
}

// ---- hk:primary-actions ----
function checkPrimaryActions(ctx) {
  var sel = ctx.opts && ctx.opts.primarySelector;
  var btns = D.querySelectorAll(sel || 'button,input[type=submit],a[role=button],[role=button]');
  var pageBg = parseColour(W.getComputedStyle(D.body).backgroundColor) || { r: 255, g: 255, b: 255, a: 1 };
  var out = [];
  for (var i = 0; i < btns.length; i++) {
    if ((i & 15) === 0 && stop()) break;
    var el = btns[i];
    if (!visible(el) || el.disabled) continue;
    var cs = W.getComputedStyle(el);
    var bg = parseColour(cs.backgroundColor);
    if (!bg || bg.a < 0.9) continue;
    var contrast = Math.abs(lum([bg.r, bg.g, bg.b]) - lum([pageBg.r, pageBg.g, pageBg.b]));
    if (sel || contrast > 0.25) out.push(el);
  }
  var cand = th(ctx.opts, 'candidateAbove');
  if (out.length <= cand) return { items: [], examined: btns.length, summaryValue: { primary: out.length } };
  return { items: [item('hk:primary-actions', 'signal', out[0], { value: { primary: out.length, names: out.slice(0, 6).map(function (e) { return clip(nameOf(e), 40); }) }, threshold: { candidateAbove: cand }, summary: out.length + ' buttons are styled as the primary action in one view.' })], examined: btns.length };
}

// ---- hk:tokens (colours and fonts outside the local token set; only when the rubric supplies the set) ----
function checkTokens(ctx) {
  var tok = ctx.opts && ctx.opts.tokens;
  if (!tok || !tok.colors || !tok.fonts) return { skipped: 'no design token set was loaded' };
  var colours = {}, fonts = {};
  tok.colors.forEach(function (c) { var p = parseColour(c); if (p) colours[p.r + ',' + p.g + ',' + p.b] = true; else colours[String(c).toLowerCase()] = true; });
  tok.fonts.forEach(function (f) { fonts[canon(f)] = true; });
  var out = [];
  var els = D.body ? D.body.querySelectorAll('*') : [];
  var seenC = {}, seenF = {};
  for (var i = 0; i < els.length && i < 5000 && out.length < 30; i++) {
    if ((i & 63) === 0 && stop()) break;
    var el = els[i];
    if (!(el.innerText || '').trim() || !visible(el)) continue;
    var cs = W.getComputedStyle(el);
    var c = parseColour(cs.color);
    if (c && c.a > 0.05) { var k = c.r + ',' + c.g + ',' + c.b; if (!colours[k] && !seenC[k]) { seenC[k] = true; out.push(item('hk:tokens', 'signal', el, { value: { property: 'color', value: cs.color }, summary: 'Text colour ' + cs.color + ' is not a design token.' })); } }
    var fam = canon(cs.fontFamily.split(',')[0].replace(/["']/g, ''));
    if (fam && !fonts[fam] && !seenF[fam]) { seenF[fam] = true; out.push(item('hk:tokens', 'signal', el, { value: { property: 'font-family', value: clip(cs.fontFamily, 80) }, summary: 'Font ' + clip(cs.fontFamily, 60) + ' is not a design token.' })); }
  }
  return { items: out, examined: els.length };
}

// ---- hk:loading-stuck (busy indicators and how long they have been there; the tracker is an init script part) ----
var BUSY = '[role=progressbar],[aria-busy=true],[class*=skeleton],[class*=shimmer],[class*=spinner],[class*=loading]';
function busyNow() {
  var els = D.querySelectorAll(BUSY);
  var out = [];
  for (var i = 0; i < els.length && out.length < 20; i++) { var el = els[i]; if (visible(el)) out.push(el); }
  var st = D.querySelectorAll('[role=status],[aria-live]');
  for (var j = 0; j < st.length && out.length < 20; j++) { if (visible(st[j]) && /\b(loading|please wait|one moment|working)\b/i.test(st[j].innerText || '')) out.push(st[j]); }
  return out;
}
function checkLoadingStuck(ctx) {
  var els = busyNow();
  var tracker = W.__hoikeBusy;
  var sig = th(ctx.opts, 'signalAfterMs'), fail = th(ctx.opts, 'failAfterMs');
  var out = [];
  els.forEach(function (el) {
    var key = selectorOf(el);
    var since = tracker && tracker.active && tracker.active[key] ? tracker.active[key].since : null;
    var age = since === null ? null : Math.round(nowMs() - since);
    var outcome = age === null ? 'signal' : age >= fail ? 'fail' : age >= sig ? 'signal' : null;
    if (age === null) out.push(item('hk:loading-stuck', 'signal', el, { value: { ageMs: null, tracked: false }, threshold: { signalAfterMs: sig, failAfterMs: fail }, summary: 'A busy indicator is showing at capture (it was not tracked, so its age is unknown).', soft: true }));
    else if (outcome) out.push(item('hk:loading-stuck', outcome, el, { value: { ageMs: age, tracked: true }, threshold: { signalAfterMs: sig, failAfterMs: fail }, summary: 'A busy indicator has been showing for ' + Math.round(age / 1000) + ' s.' }));
  });
  return { items: out, examined: els.length, busyNow: els.length };
}

var CHECKS = [
  ['hk:target-size', checkTargetSize], ['hk:input-font', checkInputFont], ['hk:viewport-meta', checkViewportMeta], ['hk:reflow', checkReflow],
  ['hk:nesting', checkNesting], ['hk:reading-measure', checkReadingMeasure], ['hk:clipped-text', checkClippedText], ['hk:names', checkNames],
  ['hk:volatile-names', checkVolatileNames], ['hk:dead-end', checkDeadEnd], ['hk:empty-region', checkEmptyRegion], ['hk:content-lint', checkContentLint],
  ['hk:primary-actions', checkPrimaryActions], ['hk:tokens', checkTokens], ['hk:loading-stuck', checkLoadingStuck]
];
`;
