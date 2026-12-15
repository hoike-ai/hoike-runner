import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import type { InitScriptPart } from '../../medium/browser/init-script-part.js';
import { PAGE_SELECTOR } from './page/lib.js';

// The two parts of the init script that must be there before the page is (lane P's assembler takes them): the web-vitals observers and the
// loading tracker. Both are silent (no console lines) and read-only: they observe, and the measurement bundle reads what they collected
// (`window.__hoikeVitals`, `window.__hoikeBusy`) when a review capture or a session `checks` asks.

const require = createRequire(import.meta.url);

/** The attribution build of web-vitals as a plain script (the package exports the module and the UMD builds; the IIFE sits beside them). */
function webVitalsIife(): string {
  const umd = require.resolve('web-vitals/attribution');
  return readFileSync(umd.replace(/web-vitals\.attribution\.umd\.cjs$/, 'web-vitals.attribution.iife.js'), 'utf8');
}

const VITALS_GLUE = String.raw`
var v = window.__hoikeVitals = { inp: [] };
function target(a) { try { return a && (a.target || a.interactionTarget || a.largestShiftTarget) ? String(a.target || a.interactionTarget || a.largestShiftTarget).slice(0, 160) : undefined; } catch (e) { return undefined; } }
function put(name, m) { v[name] = { value: m.value, rating: m.rating, target: target(m.attribution), at: Math.round(performance.now()) }; }
try {
  webVitals.onLCP(function (m) { put('lcp', m); }, { reportAllChanges: true });
  webVitals.onCLS(function (m) { put('cls', m); }, { reportAllChanges: true });
  webVitals.onFCP(function (m) { put('fcp', m); });
  webVitals.onTTFB(function (m) { put('ttfb', m); });
} catch (e) { /* a browser without the observers just reports fewer vitals */ }
// Interactions, one entry each: the longest event of an interaction id, with when it happened, so a step's INP is the worst since the step began.
try {
  var seen = {};
  new PerformanceObserver(function (list) {
    list.getEntries().forEach(function (e) {
      if (!e.interactionId) return;
      var k = String(e.interactionId);
      var at = Math.round(e.startTime + e.duration);
      var tgt = e.target && e.target.tagName ? e.target.tagName.toLowerCase() + (e.target.id ? '#' + String(e.target.id).slice(0, 40) : '') : undefined;
      var cur = seen[k];
      if (cur) { if (e.duration > cur.value) { cur.value = e.duration; cur.at = at; } return; }
      cur = { value: e.duration, at: at, target: tgt };
      seen[k] = cur;
      v.inp.push(cur);
      if (v.inp.length > 60) v.inp.shift();
    });
  }).observe({ type: 'event', durationThreshold: 16, buffered: true });
} catch (e) { /* event timing is not available */ }
`;

/** The web-vitals observers (LCP, CLS, FCP, TTFB and every interaction with its duration), installed before the page's own scripts. */
export function webVitalsPart(): InitScriptPart {
  let source: string | undefined;
  return {
    name: 'web-vitals',
    version: '1',
    order: 310,
    appliesTo: () => true,
    source: () => {
      source ??= `(function () {\nif (window.__hoikeVitals) return;\n${webVitalsIife()}\n${VITALS_GLUE}\n})();`;
      return source;
    },
  };
}

const TRACKER_GLUE = String.raw`
var BUSY = '[role=progressbar],[aria-busy=true],[class*=skeleton],[class*=shimmer],[class*=spinner],[class*=loading],[role=status],[aria-live]';
var STATUS_TEXT = /\b(loading|please wait|one moment|working)\b/i;
var b = window.__hoikeBusy = { active: {}, history: [], scans: 0, scanMs: 0 };
function isVisible(el) {
  try { if (typeof el.checkVisibility === 'function') return el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }); } catch (e) { /* fall through */ }
  var r = el.getBoundingClientRect();
  return r.width > 0 && r.height > 0;
}
var lastScanMs = 0;
function scan() {
  var started = performance.now();
  var seen = {};
  var els;
  try { els = D.querySelectorAll(BUSY); } catch (e) { return; }
  var n = 0;
  for (var i = 0; i < els.length && n < 30; i++) {
    var el = els[i];
    var role = el.getAttribute('role');
    // A status region or live region counts only while it says it is loading; the rest of the selector is a busy indicator by itself.
    if ((role === 'status' || el.hasAttribute('aria-live')) && !(role === 'progressbar' || el.getAttribute('aria-busy') === 'true') && !STATUS_TEXT.test(el.textContent || '')) continue;
    if (!isVisible(el)) continue;
    n++;
    var k = selectorOf(el);
    seen[k] = true;
    if (!b.active[k]) b.active[k] = { since: started };
  }
  Object.keys(b.active).forEach(function (key) {
    if (seen[key]) return;
    b.history.push({ key: key, since: Math.round(b.active[key].since), until: Math.round(started) });
    delete b.active[key];
    if (b.history.length > 30) b.history.shift();
  });
  lastScanMs = performance.now() - started;
  b.scans++;
  b.scanMs += lastScanMs;
}
// One scan a second, in idle time, and never while the page is hidden. There is no mutation observer: on a page that changes all the time it would run on every change,
// in the same tasks the vitals and the step's wait measure. How often it scans follows what a scan costs (at most about 1% of the main thread), so a big page is scanned less often.
function later() {
  var wait = Math.max(1000, Math.round(lastScanMs * 100));
  setTimeout(function () {
    var run = function () { if (!D.hidden) scan(); later(); };
    if (typeof window.requestIdleCallback === 'function') window.requestIdleCallback(run, { timeout: 2000 }); else run();
  }, wait);
}
later();
`;

/** The loading tracker: remembers when each busy indicator appeared and when it cleared, so `hk:loading-stuck` can say how long one has been there. */
export function loadingTrackerPart(): InitScriptPart {
  const source = `(function () {\nif (window.__hoikeBusy) return;\nvar D = document;\n${PAGE_SELECTOR}\n${TRACKER_GLUE}\n})();`;
  return { name: 'loading-tracker', version: '2', order: 300, appliesTo: () => true, source: () => source };
}

/** Both parts, in assembly order. */
export function measurementInitParts(): InitScriptPart[] {
  return [loadingTrackerPart(), webVitalsPart()];
}
