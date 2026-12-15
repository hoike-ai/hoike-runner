import type { JsonValue } from '../contracts/common.js';
import type { RubricCheck } from '../contracts/rubric.js';

// What the measurement code needs to know about a check that the rubric owns: the requirements it implements, its category leaves (the first
// is the fingerprint's), whether the measurement reviewer proposes findings for it, and its thresholds. `rubric/checks.json` is the
// authority; `builtInCatalog` is the same data the code carries so a check runs without the rubric loaded (a supplied image analysed on upload, a unit
// test). `catalogFromRubric` builds the production catalog from the stored checks. A test compares the two when both files exist.

export interface CheckMeta {
  id: string;
  implements: readonly string[];
  categories: readonly string[];
  autoPropose: boolean;
  thresholds?: Record<string, JsonValue>;
}

export interface CheckCatalog {
  get(id: string): CheckMeta | undefined;
}

const meta = (id: string, implementsIds: string[], categories: string[], autoPropose = false, thresholds?: Record<string, JsonValue>): CheckMeta => ({
  id,
  implements: implementsIds,
  categories,
  autoPropose,
  ...(thresholds !== undefined ? { thresholds } : {}),
});

/** The check set of the spec's "Checks" table with the requirement ids the rubric uses. */
const BUILT_IN: CheckMeta[] = [
  meta('hk:target-size', ['wcag22:2.5.8', 'hig:control-size', 'android:touch-target', 'fl:MOBILE-TAP'], ['UX.INPUT.TARGETS'], false, { failBelowPx: 24, signalBelowPxIos: 44, signalBelowPxAndroid: 48, floorKeys: { failBelowPx: 'wcag22:2.5.8#minTargetPx' } }),
  meta('hk:input-font', ['mobileweb:input-16px', 'fl:MOBILE-FORMS'], ['UX.FORMS.INPUT-ZOOM'], true, { minPx: 16 }),
  meta('hk:viewport-meta', ['wcag22:1.4.4', 'mobileweb:viewport'], ['UX.MOBILE.VIEWPORT'], true, { minMaxScale: 2, floorKeys: { minMaxScale: 'wcag22:1.4.4#minZoomPercent/100' } }),
  meta('hk:reflow', ['wcag22:1.4.10', 'fl:NO-HSCROLL', 'fl:NO-MINWIDTH'], ['UX.MOBILE.REFLOW'], true, { autoProposeAtWidthPx: 390 }),
  meta('hk:nesting', ['fl:LAYOUT-NONEST', 'lawsofux:common-region'], ['UX.LAYOUT.NESTING'], false, { signalDepth: 2, candidateDepth: 3 }),
  meta('hk:reading-measure', ['fl:READ-MEASURE'], ['UX.LAYOUT.MEASURE'], false, { minChars: 60, maxChars: 70, paragraphMinChars: 200 }),
  meta('hk:content-lint', ['fl:COPY-SENTENCE', 'fl:COPY-UPPERCASE', 'govuk-style:a-to-z'], ['UX.CONTENT.STYLE'], false, { uppercaseMaxPx: 12 }),
  meta('hk:primary-actions', ['fl:ACTION-PRIMARY', 'nn10:H8'], ['UX.LAYOUT.EMPHASIS'], false, { candidateAbove: 1 }),
  meta('hk:tokens', ['fl:TOKENS'], ['UX.CONSIST.TOKENS']),
  meta('hk:clipped-text', ['nn10:H8', 'wcag22:1.4.12'], ['UX.PERCEIVE.TEXT-SIZE']),
  meta('hk:names', ['wcag22:2.4.4', 'wcag22:2.4.6', 'nn10:H4'], ['UX.ROBUST.NAMES']),
  meta('hk:volatile-names', ['fl:STABLE-NAMES'], ['UX.ROBUST.STABLE-NAMES']),
  meta('hk:dead-end', ['nn10:H3', 'nn10:H9'], ['UX.CONTROL.REVERSAL', 'UX.ERROR.RECOVERY']),
  meta('hk:loading-stuck', ['nn10:H1', 'fl:STATES'], ['UX.STATUS.LOADING'], true, { signalAfterMs: 10000, failAfterMs: 30000 }),
  meta('hk:empty-region', ['fl:STATES', 'nn10:H1'], ['UX.STATUS.STATES']),
  meta('hk:native-dialog', ['nn10:H4'], ['UX.CONTROL.DIALOGS']),
  meta('hk:write-on-open', ['nn10:H3', 'nn10:H5'], ['UX.ERROR.PREVENTION'], true),
  meta('hk:console', [], ['UX.ROBUST.STRUCTURE']),
  meta('hk:header-bands', ['nn10:H8', 'hig:navigation-bars', 'material3:top-app-bar', 'fl:LAYOUT-NOREDUNDANT'], ['UX.LAYOUT.CHROME', 'UX.LAYOUT.HIERARCHY'], false, { signalBands: 3 }),
  meta('hk:chrome-share', ['nn10:H8', 'hig:navigation-bars', 'fl:LAYOUT-NOREDUNDANT'], ['UX.LAYOUT.CHROME'], false, { phoneSignal: 0.25, phoneStrong: 0.33 }),
  meta('hk:edge-alignment', ['lawsofux:uniform-connectedness', 'hig:layout', 'material3:layout'], ['UX.LAYOUT.ALIGNMENT'], false, { clusterPt: 2, maxLeftEdges: 2, nearMissMinPt: 2, nearMissMaxPt: 16 }),
  meta('hk:lonely-control', ['lawsofux:proximity', 'lawsofux:common-region', 'fl:LAYOUT-NONEST', 'fl:ACTION-PRIMARY'], ['UX.LAYOUT.GROUPING', 'UX.LAYOUT.EMPHASIS'], false, { maxColumnShare: 0.6 }),
  meta('hk:trailing-meta-gap', ['nn10:H8', 'hig:lists-and-tables', 'material3:lists'], ['UX.LAYOUT.DENSITY'], false, { narrowestWidth: 320 }),
  meta('hk:row-structure', ['hig:lists-and-tables', 'material3:lists', 'fl:STATES'], ['UX.LAYOUT.DENSITY']),
  meta('hk:dead-space', ['fl:STATES', 'nn10:H1', 'hig:lists-and-tables'], ['UX.LAYOUT.WHITESPACE', 'UX.STATUS.STATES'], false, { sparseItems: 3, emptyShare: 0.4 }),
  meta('hk:duplicate-actions', ['nn10:H4', 'nn10:H8', 'fl:ACTION-PRIMARY', 'hig:toolbars'], ['UX.LAYOUT.REDUNDANCY']),
  meta('hk:journey-metrics', ['iso9241-11:usability'], ['UX.NAV.WAYFINDING', 'UX.STATUS.FEEDBACK']),
  meta('wv:lcp', ['cwv:lcp'], ['UX.PERF.LOAD']),
  meta('wv:cls', ['cwv:cls'], ['UX.PERF.STABILITY']),
  meta('wv:inp', ['cwv:inp'], ['UX.PERF.RESPONSIVE']),
  meta('wv:fcp', [], ['UX.PERF.LOAD']),
  meta('wv:ttfb', [], ['UX.PERF.LOAD']),
];

const BY_ID = new Map(BUILT_IN.map((m) => [m.id, m]));

/** The catalog the code carries. Unknown ids (every `axe:*` rule) answer `undefined`: the axe mapper derives theirs from the rule's tags. */
export const builtInCatalog: CheckCatalog = { get: (id) => BY_ID.get(id) };

export function builtInChecks(): CheckMeta[] {
  return BUILT_IN.map((m) => ({ ...m }));
}

/** The catalog from the stored rubric's checks. */
export function catalogFromRubric(checks: readonly RubricCheck[]): CheckCatalog {
  const byId = new Map<string, CheckMeta>();
  for (const c of checks) {
    const thresholds = c.thresholds !== undefined && c.thresholds !== null && typeof c.thresholds === 'object' && !Array.isArray(c.thresholds) ? (c.thresholds as Record<string, JsonValue>) : undefined;
    byId.set(c.id, { id: c.id, implements: c.implements, categories: c.categories, autoPropose: c.autoPropose, ...(thresholds !== undefined ? { thresholds } : {}) });
  }
  return { get: (id) => byId.get(id) ?? BY_ID.get(id) };
}

/** A catalog that prefers `primary` and falls back to the built-in one. */
export function withFallback(primary: CheckCatalog): CheckCatalog {
  return { get: (id) => primary.get(id) ?? BY_ID.get(id) };
}
