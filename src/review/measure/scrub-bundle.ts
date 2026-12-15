import { scrubPageText } from './map-result.js';
import type { BundleResult } from './result.js';

/**
 * The bundle's answer with the page text in it scrubbed (e-mail addresses and phone numbers replaced), where the mapping to observations would scrub it anyway. A runner does
 * this before an event is made, so that what leaves the customer's network is already scrubbed. Scrubbing twice changes nothing.
 */
export function scrubBundle(r: BundleResult): BundleResult {
  return {
    ...r,
    checks: r.checks.map((c) => ({ ...c, summary: scrubPageText(c.summary, 300) })),
    timedOut: r.timedOut.map((t) => ({ ...t, reason: scrubPageText(t.reason, 200) })),
    errors: r.errors.map((e) => ({ ...e, error: scrubPageText(e.error, 200) })),
    axe: r.axe === null ? null : {
      ...r.axe,
      violations: r.axe.violations.map(issue),
      incomplete: r.axe.incomplete.map(issue),
    },
    layout: { ...r.layout, controls: r.layout.controls.map((c) => ({ ...c, label: scrubPageText(c.label, 200) })) },
    vitals: r.vitals === null ? null : {
      ...r.vitals,
      ...(r.vitals.inp !== undefined ? { inp: r.vitals.inp.map((v) => (v.target !== undefined ? { ...v, target: scrubPageText(v.target, 120) } : v)) } : {}),
      ...Object.fromEntries((['lcp', 'cls', 'fcp', 'ttfb'] as const).flatMap((k) => { const v = r.vitals?.[k]; return v?.target !== undefined ? [[k, { ...v, target: scrubPageText(v.target, 120) }]] : []; })),
    },
  };
}

const issue = (i: NonNullable<BundleResult['axe']>['violations'][number]): typeof i => ({
  ...i,
  nodes: i.nodes.map((n) => ({
    ...n,
    ...(n.html !== undefined ? { html: scrubPageText(n.html, 160) } : {}),
    ...(n.why !== undefined ? { why: scrubPageText(n.why, 240) } : {}),
  })),
});
