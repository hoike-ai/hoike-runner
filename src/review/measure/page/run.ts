// The bundle's entry: `__hoikeMeasure.run(opts)` runs the Hoʻike checks, collects the atoms, runs axe-core in stages inside a time box, reads the
// vitals and the busy tracker (the init script parts), and answers one JSON object of at most `maxBytes` (256 KiB).

export const PAGE_RUN = String.raw`
function withDeadline(p, ms) {
  return new Promise(function (resolve) {
    var done = false;
    var timer = setTimeout(function () { if (!done) { done = true; resolve({ timeout: true }); } }, Math.max(1, ms));
    p.then(function (v) { if (!done) { done = true; clearTimeout(timer); resolve({ value: v }); } }, function (e) { if (!done) { done = true; clearTimeout(timer); resolve({ error: e }); } });
  });
}
function axeIssue(v, kind) {
  var nodes = (v.nodes || []).slice(0, kind.nodeCap).map(function (n) {
    var o = { target: (n.target || []).map(function (t) { return typeof t === 'string' ? clip(t, 160) : '[frame]'; }).slice(0, 2), html: clip(n.html, 140) };
    var fs = n.failureSummary ? clip(String(n.failureSummary).split('\n').slice(1, 3).join(' '), 220) : '';
    if (fs) o.why = fs;
    var any = (n.any || []).concat(n.all || []).concat(n.none || []);
    if (any.length > 0 && any[0].data !== undefined && any[0].data !== null) { try { var s = JSON.stringify(any[0].data); if (s.length <= 300) o.data = JSON.parse(s); } catch (e) { /* data is optional */ } }
    var sel = n.target && typeof n.target[0] === 'string' ? n.target[0] : null;
    if (sel) { try { var el = D.querySelector(sel); if (el) { o.box = docBox(el.getBoundingClientRect()); o.role = roleOf(el); var nm = nameOf(el); if (nm) o.name = nm; } } catch (e) { /* a selector axe wrote that querySelector will not take */ } }
    return o;
  });
  return { id: v.id, impact: v.impact || null, tags: (v.tags || []).filter(function (t) { return /^(wcag|best-practice|cat\.|ACT)/.test(t); }).slice(0, 8), help: clip(v.help, 160), nodeCount: (v.nodes || []).length, nodes: nodes };
}
// axe-core cannot be stopped once a run has started (its rules run in one synchronous block), so the time box is kept by what is started: the rules go in groups, each
// started only when the time left covers what the groups so far say it costs, and a page too big for the box skips axe-core. A run that the box gave up on still goes on in
// the page; it is remembered (\`W.__hoikeAxe\`), and a capture that finds one still going reports \`busy\` instead of starting another (axe-core refuses to run twice at once).
var AXE_TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa', 'best-practice'];
// What each stage costs, relative to the whole of the light rules (1.0). Measured with Chromium on two CPUs, on pages of 600 to 4000 elements: colour contrast
// 0.8 to 1.15, target size 0.3 to 0.46, and a little more than that on a cold page; these are the upper ends. The estimate is the cost per weight seen so far times this, and 1.3 over.
var AXE_WEIGHT = { 'color-contrast': 1.2, 'target-size': 0.5 };
async function runAxe(opts, deadline, result) {
  var A = W.axe;
  var nodes = D.getElementsByTagName('*').length;
  var maxNodes = opts.axeMaxNodes || 4500;
  result.axe = { version: A.version, status: 'ok', violations: [], incomplete: [], passedRules: 0, stages: [], nodes: nodes };
  if (A._running || (W.__hoikeAxe && W.__hoikeAxe.pending)) { result.axe.status = 'busy'; result.axe.reason = 'axe-core from an earlier capture of this page is still running in it, so it was not started again.'; return; }
  if (nodes > maxNodes) { result.axe.status = 'skipped'; result.axe.reason = 'The page has ' + nodes + ' elements; axe-core was skipped to stay inside its time box (limit ' + maxNodes + ').'; return; }
  var light = opts.only ? [] : A.getRules(AXE_TAGS).map(function (r) { return r.ruleId; }).filter(function (id) { return id !== 'color-contrast' && id !== 'target-size'; });
  var groupCount = nodes < 1200 ? 1 : nodes < 3000 ? 3 : 6;
  var size = Math.ceil(light.length / groupCount);
  var stages = [];
  for (var g = 0; g < groupCount; g++) {
    var ids = light.slice(g * size, (g + 1) * size);
    if (ids.length === 0) continue;
    var off = {};
    light.forEach(function (id) { if (ids.indexOf(id) < 0) off[id] = { enabled: false }; });
    off['color-contrast'] = { enabled: false };
    off['target-size'] = { enabled: false };
    stages.push({ name: groupCount === 1 ? 'rules' : 'rules-' + (g + 1), weight: ids.length / light.length, options: { runOnly: { type: 'tag', values: AXE_TAGS }, rules: off } });
  }
  stages.push({ name: 'color-contrast', weight: AXE_WEIGHT['color-contrast'], options: { runOnly: { type: 'rule', values: ['color-contrast'] } } });
  stages.push({ name: 'target-size', weight: AXE_WEIGHT['target-size'], options: { runOnly: { type: 'rule', values: ['target-size'] }, rules: { 'target-size': { enabled: true } } } });
  if (opts.only) stages = stages.filter(function (s) { return opts.only.indexOf('axe:' + s.name) >= 0; });
  var kind = { nodeCap: opts.axeNodeCap || 8 };
  var spentMs = 0;
  var spentWeight = 0;
  var gaveUp = false;
  for (var s = 0; s < stages.length; s++) {
    var left = deadline - nowMs();
    var st = { name: stages[s].name };
    // Once a stage has been given up on, axe-core is still busy in the page: nothing more is started.
    if (gaveUp) { st.status = 'timeout'; st.reason = 'an earlier stage is still running in the page'; result.axe.stages.push(st); continue; }
    var estimate = spentWeight > 0 ? Math.round((spentMs / spentWeight) * stages[s].weight * 1.3) : 0;
    if (left < 80 || (estimate > 0 && estimate > left)) {
      st.status = 'timeout'; st.reason = left < 80 ? 'out of time before it started' : 'not started: it would take about ' + estimate + ' ms and ' + Math.max(0, Math.round(left)) + ' ms were left';
      st.estimateMs = estimate; result.axe.stages.push(st); result.axe.status = 'timeout'; continue;
    }
    var t1 = nowMs();
    var base = { resultTypes: ['violations', 'incomplete', 'passes'], iframes: false, elementRef: false, xpath: false, selectors: true, ancestry: false, reporter: 'v1' };
    var run = A.run(D, Object.assign({}, base, stages[s].options));
    var tracked = run.then(function () { return null; }, function () { return null; }).then(function () { if (W.__hoikeAxe && W.__hoikeAxe.pending === tracked) W.__hoikeAxe.pending = null; });
    W.__hoikeAxe = { pending: tracked, startedAt: t1 };
    var got = await withDeadline(run, left);
    st.ms = Math.round(nowMs() - t1);
    if (got.timeout) { st.status = 'timeout'; st.reason = 'axe-core did not finish in the time box'; result.axe.status = 'timeout'; result.axe.stages.push(st); gaveUp = true; continue; }
    if (got.error) { st.status = 'error'; st.reason = clip(got.error && got.error.message || got.error, 200); result.axe.stages.push(st); if (result.axe.status === 'ok') result.axe.status = 'error'; continue; }
    st.status = 'ok';
    spentMs += st.ms; spentWeight += stages[s].weight;
    var r = got.value;
    (r.violations || []).forEach(function (v) { result.axe.violations.push(axeIssue(v, kind)); });
    (r.incomplete || []).forEach(function (v) { result.axe.incomplete.push(axeIssue(v, kind)); });
    result.axe.passedRules += (r.passes || []).length;
    result.axe.stages.push(st);
  }
}
function readVitals() {
  var v = W.__hoikeVitals;
  if (!v) return null;
  try { var o = JSON.parse(JSON.stringify(v)); o.now = Math.round(nowMs() * 10) / 10; o.timeOrigin = W.performance.timeOrigin; return o; } catch (e) { return null; }
}
function readBusy() {
  var b = W.__hoikeBusy;
  if (!b) return null;
  try { return { active: Object.keys(b.active || {}).length, history: (b.history || []).slice(-10) }; } catch (e) { return null; }
}
function sizeOf(o) { try { return JSON.stringify(o).length; } catch (e) { return 1 << 30; } }
function shrink(result, maxBytes) {
  var steps = [
    function () { if (result.axe) { ['violations', 'incomplete'].forEach(function (k) { (result.axe[k] || []).forEach(function (i) { i.nodes = i.nodes.slice(0, 3); }); }); } },
    function () { result.checks = result.checks.slice(0, Math.max(40, Math.floor(result.checks.length / 2))); },
    function () { result.layout.atoms = result.layout.atoms.slice(0, 300); result.layout.controls = result.layout.controls.slice(0, 40); },
    function () { if (result.axe) { ['violations', 'incomplete'].forEach(function (k) { (result.axe[k] || []).forEach(function (i) { i.nodes = i.nodes.slice(0, 1).map(function (n) { return { target: n.target }; }); }); }); } },
    function () { result.layout.atoms = result.layout.atoms.slice(0, 120); result.checks = result.checks.slice(0, 30); },
    function () { if (result.axe) { result.axe.incomplete = result.axe.incomplete.slice(0, 20); result.axe.violations = result.axe.violations.slice(0, 40); } },
    function () { if (result.axe) { result.axe.incomplete = result.axe.incomplete.slice(0, 5); result.axe.violations = result.axe.violations.slice(0, 10); } result.checks = result.checks.slice(0, 10); },
    function () { result.layout.atoms = []; result.layout.controls = []; result.layout.dividers = []; if (result.axe) { result.axe.incomplete = []; result.axe.violations = result.axe.violations.slice(0, 3); } result.checks = result.checks.slice(0, 3); }
  ];
  var i = 0;
  while (sizeOf(result) > maxBytes && i < steps.length) { steps[i++](); result.truncated = true; }
  return sizeOf(result);
}
async function run(opts) {
  opts = opts || {};
  var t0 = nowMs();
  var budget = opts.budgetMs || 3000;
  var de = D.documentElement;
  var result = {
    version: VERSION, url: W.location.href, title: clip(D.title, 120), lang: de.getAttribute('lang') || '',
    viewport: { w: de.clientWidth, h: W.innerHeight, dpr: W.devicePixelRatio, scrollY: Math.round(W.scrollY), scrollX: Math.round(W.scrollX) },
    doc: { w: de.scrollWidth, h: Math.max(de.scrollHeight, D.body ? D.body.scrollHeight : 0), nodes: D.getElementsByTagName('*').length },
    checks: [], coverage: [], skipped: [], errors: [], timedOut: [], axe: null, layout: null, vitals: null, busy: null, timings: {}, truncated: false, ua: W.navigator.userAgent
  };
  var touch = (W.navigator.maxTouchPoints || 0) > 0 && /Mobi|iPhone|iPad|Android/.test(W.navigator.userAgent);
  var cls = opts.deviceClass;
  if (!cls || cls === 'auto') { var iw = W.innerWidth; cls = touch && iw < 600 ? 'phone' : touch && iw < 1200 ? 'tablet' : iw >= 1440 ? 'desktop' : 'laptop'; }
  result.deviceClass = cls;
  var ctx = { opts: opts, deviceClass: cls, vw: de.clientWidth, vh: W.innerHeight };
  // The Hoʻike checks and the layout share the first part of the box; axe-core gets what is left of it.
  var checksBudget = opts.checksBudgetMs || Math.min(1500, Math.round(budget * 0.5));
  setDeadline(t0 + checksBudget);
  var tc = nowMs();
  CHECKS.forEach(function (c) {
    var id = c[0];
    if (opts.only && opts.only.indexOf(id) < 0) return;
    var t = nowMs();
    if (expired()) { result.timedOut.push({ check: id, reason: 'not started: the checks had used their ' + checksBudget + ' ms' }); return; }
    PARTIAL = false;
    try {
      var r = c[1](ctx);
      if (r.skipped) { result.skipped.push({ check: id, reason: r.skipped }); return; }
      var items = r.items || [];
      var cap = id === 'hk:target-size' ? 40 : 30;
      items.slice(0, cap).forEach(function (it) { result.checks.push(it); });
      var cov = { check: id, examined: r.examined === undefined ? null : r.examined, count: r.total === undefined ? items.length : r.total, ms: Math.round(nowMs() - t), value: r.summaryValue === undefined ? undefined : r.summaryValue };
      if (PARTIAL) { cov.partial = true; result.timedOut.push({ check: id, reason: 'partial: it was cut off after ' + cov.ms + ' ms with ' + (cov.examined === null ? 'some' : cov.examined) + ' elements examined' }); }
      result.coverage.push(cov);
    } catch (e) { result.errors.push({ check: id, error: clip(e && e.message || e, 200) }); }
  });
  result.timings.checksMs = Math.round(nowMs() - tc);
  var ta = nowMs();
  setDeadline(Math.min(t0 + budget, ta + 700));
  PARTIAL = false;
  if (opts.only) result.layout = { atoms: [], controls: [], dividers: [], truncated: false };
  else try { result.layout = atomsFor(opts); if (PARTIAL) result.timedOut.push({ check: 'layout', reason: 'partial: the boxes of the first screen were cut off after ' + Math.round(nowMs() - ta) + ' ms' }); } catch (e) { result.layout = { atoms: [], controls: [], dividers: [], truncated: false }; result.errors.push({ check: 'layout', error: clip(e && e.message || e, 200) }); }
  setDeadline(Infinity);
  result.timings.atomsMs = Math.round(nowMs() - ta);
  var tx = nowMs();
  if (opts.axe !== false && W.axe && typeof W.axe.run === 'function') {
    try { await runAxe(opts, t0 + budget, result); } catch (e) { result.axe = { version: W.axe.version, status: 'error', reason: clip(e && e.message || e, 200), violations: [], incomplete: [], passedRules: 0, stages: [] }; }
  }
  result.timings.axeMs = Math.round(nowMs() - tx);
  result.vitals = readVitals();
  result.busy = readBusy();
  result.timings.totalMs = Math.round(nowMs() - t0);
  result.bytes = shrink(result, opts.maxBytes || 250 * 1024);
  return result;
}
`;
