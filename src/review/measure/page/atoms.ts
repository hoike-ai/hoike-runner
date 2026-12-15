// The DOM basis of the composition checks: the first viewport's text, controls and media as boxes, in document CSS px. The server
// builds the same `Layout` from these that it builds from pixels (`layoutFromAtoms`), so one set of checks serves both. Atoms are data about
// geometry and names; they hold no page content beyond a control's accessible name, which the scrubbing of observations treats like any text.

export const PAGE_ATOMS = String.raw`
function atomsFor(opts) {
  var limit = (opts && opts.atomsHeight) || W.innerHeight || D.documentElement.clientHeight;
  var atoms = [];
  var controls = [];
  var skipText = new Set();
  var cap = (opts && opts.maxAtoms) || 700;
  function push(a) { if (atoms.length < cap) atoms.push(a); }

  // Controls: their whole box is one atom, and the text inside is not counted again.
  var acts = actionables();
  for (var i = 0; i < acts.length; i++) {
    if ((i & 15) === 0 && stop()) break;
    var el = acts[i];
    var r = el.getBoundingClientRect();
    var b = docBox(r);
    if (b.y >= limit) continue;
    var cs = W.getComputedStyle(el);
    var bw = parseFloat(cs.borderTopWidth) + parseFloat(cs.borderBottomWidth) + parseFloat(cs.borderLeftWidth) + parseFloat(cs.borderRightWidth);
    var bg = parseColour(cs.backgroundColor);
    var pbg = el.parentElement ? parseColour(W.getComputedStyle(el.parentElement).backgroundColor) : null;
    var filled = !!bg && bg.a >= 0.5 && (!pbg || pbg.a < 0.5 || Math.abs(bg.r - pbg.r) + Math.abs(bg.g - pbg.g) + Math.abs(bg.b - pbg.b) > 30);
    var outlined = !filled && bw >= 2 && cs.borderTopStyle !== 'none' && b.h >= 16;
    var hasText = (el.innerText || '').trim().length > 0 || nameOf(el).length > 0 && el.tagName !== 'IMG' && !el.querySelector('svg,img');
    var kind = filled ? 'filled' : outlined ? 'outlined' : (el.querySelector('svg,img') && !(el.innerText || '').trim()) || (b.w <= 48 && b.h <= 48 && !(el.innerText || '').trim()) ? 'icon' : 'text';
    var role = roleOf(el);
    var name = nameOf(el);
    var dest = role === 'link' ? hrefOf(el) : '';
    push({ k: 'c', x: b.x, y: b.y, w: b.w, h: b.h, ct: kind, role: role, name: name, dest: dest });
    if (controls.length < 80) controls.push({ label: name, role: role, destination: dest, box: b });
    skipText.add(el);
  }

  function insideSkipped(n) {
    for (var p = n.parentElement; p; p = p.parentElement) { if (skipText.has(p)) return true; }
    return false;
  }
  // Text: one atom per line fragment of every visible text node.
  var walker = D.createTreeWalker(D.body || D.documentElement, NodeFilter.SHOW_TEXT, null);
  var node;
  var seen = 0;
  var range = D.createRange();
  while ((node = walker.nextNode()) && seen < 6000) {
    seen++;
    if ((seen & 31) === 0 && stop()) break;
    var t = node.nodeValue;
    if (!t || !/\S/.test(t)) continue;
    var par = node.parentElement;
    if (!par) continue;
    var tag = par.tagName;
    if (tag === 'SCRIPT' || tag === 'STYLE' || tag === 'NOSCRIPT' || tag === 'TEMPLATE') continue;
    if (insideSkipped(node)) continue;
    if (!visible(par)) continue;
    range.selectNodeContents(node);
    var rects = range.getClientRects();
    for (var k = 0; k < rects.length; k++) {
      var rr = rects[k];
      if (rr.width < 1 || rr.height < 1) continue;
      var bx = docBox(rr);
      if (bx.y >= limit) continue;
      push({ k: 't', x: bx.x, y: bx.y, w: bx.w, h: bx.h });
    }
  }
  // Media: images, video, canvas and svg that are not inside a control.
  var media = D.querySelectorAll('img,video,canvas,svg,picture');
  for (var m = 0; m < media.length; m++) {
    if ((m & 15) === 0 && stop()) break;
    var me = media[m];
    if (insideSkipped(me) || !visible(me)) continue;
    if (me.tagName === 'svg' || me.tagName === 'SVG') { var anc = me.closest('svg'); if (anc && anc !== me) continue; }
    var mb = docBox(me.getBoundingClientRect());
    if (mb.y >= limit) continue;
    push({ k: mb.w >= 40 && mb.h >= 40 ? 'm' : 'i', x: mb.x, y: mb.y, w: mb.w, h: mb.h });
  }
  // Dividers: rules and thin wide bars, and the bottom border of a wide row.
  var dividers = [];
  var vw = D.documentElement.clientWidth;
  var cand = D.querySelectorAll('hr,[role=separator],li,tr,[class*=divider],[class*=separator],div,section,header,nav');
  for (var d = 0; d < cand.length && dividers.length < 60; d++) {
    if ((d & 31) === 0 && stop()) break;
    var de = cand[d];
    var dr = de.getBoundingClientRect();
    if (dr.width < vw * 0.6 || dr.top + W.scrollY >= limit) continue;
    var dcs = W.getComputedStyle(de);
    var thin = dr.height <= 2 && ((parseColour(dcs.backgroundColor) || { a: 0 }).a > 0.05 || parseFloat(dcs.borderTopWidth) > 0 || de.tagName === 'HR');
    var bb = parseFloat(dcs.borderBottomWidth) > 0 && dcs.borderBottomStyle !== 'none' && (parseColour(dcs.borderBottomColor) || { a: 0 }).a > 0.05;
    if (thin) dividers.push({ y: round1(dr.top + W.scrollY + dr.height / 2), x0: round1(dr.left + W.scrollX), x1: round1(dr.right + W.scrollX) });
    else if (bb && (de.tagName === 'LI' || de.tagName === 'TR' || dr.height < 120)) dividers.push({ y: round1(dr.bottom + W.scrollY - 0.5), x0: round1(dr.left + W.scrollX), x1: round1(dr.right + W.scrollX) });
  }
  return { atoms: atoms, controls: controls, dividers: dividers, truncated: atoms.length >= cap, partial: PARTIAL };
}
`;
