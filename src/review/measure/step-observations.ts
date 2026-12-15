import type { NativeDialogRecord } from '../../control/types.js';
import type { ReplayConsole, ReplayRequest } from '../../replay/types.js';
import type { JsonValue } from '../contracts/common.js';
import type { Observation, ObservationOutcome } from '../contracts/observation.js';
import { builtInCatalog, type CheckCatalog } from './catalog.js';
import type { ObservationFingerprinter } from './fingerprint.js';
import { scrubPageText } from './map-result.js';

// Observations the page does not compute: what the step engine and the browser layer already saw while the step ran. A native dialog is the shim's
// record, a write on open the request guard's, console errors and failed requests the replay's (`hk:console`, the Lighthouse best-practices
// equivalent). The capture turns them into the same observations the bundle's checks make, so one list answers "what is wrong with this screen".

export interface StepFacts {
  nativeDialogs?: readonly NativeDialogRecord[];
  /** Unsafe requests made between a navigation's start and the first action (lane P attributes them). */
  writesOnOpen?: ReadonlyArray<{ method: string; path: string; why?: string }>;
  console?: readonly ReplayConsole[];
  network?: readonly ReplayRequest[];
}

const MAX_CONSOLE = 10;

export function stepObservations(facts: StepFacts, ctx: { catalog?: CheckCatalog; fingerprint: ObservationFingerprinter; version: string }): Observation[] {
  const catalog = ctx.catalog ?? builtInCatalog;
  const out: Observation[] = [];
  const add = (check: string, outcome: ObservationOutcome, anchor: string, value: JsonValue, summary: string): void => {
    const meta = catalog.get(check);
    out.push({
      check,
      checkVersion: ctx.version,
      outcome,
      value,
      implements: [...(meta?.implements ?? [])],
      fingerprint: ctx.fingerprint(meta?.categories[0] ?? 'UX.ROBUST', anchor),
      summary: scrubPageText(summary, 300),
      basis: 'dom',
    });
  };

  for (const d of facts.nativeDialogs ?? []) {
    add('hk:native-dialog', 'signal', `dialog:${d.type}`, { type: d.type, answer: d.answer, message: scrubPageText(d.message, 200) }, `The page raised a native ${d.type} dialog ("${d.message}"); Hoʻike answered ${d.answer}.`);
  }
  for (const w of facts.writesOnOpen ?? []) {
    add('hk:write-on-open', 'fail', `${w.method} ${w.path}`, { method: w.method, path: w.path }, `The page sent ${w.method} ${w.path} when it opened, before anyone acted on it${w.why !== undefined ? ` (${w.why})` : ''}.`);
  }
  const seen = new Set<string>();
  for (const c of facts.console ?? []) {
    if (c.level === 'warning' || out.filter((o) => o.check === 'hk:console').length >= MAX_CONSOLE) continue;
    const text = scrubPageText(c.text, 200);
    if (seen.has(text)) continue;
    seen.add(text);
    add('hk:console', 'signal', `console:${text}`, { kind: c.level, text }, `Console ${c.level}: ${text}`);
  }
  for (const r of facts.network ?? []) {
    if (!r.failed || out.filter((o) => o.check === 'hk:console').length >= MAX_CONSOLE) continue;
    const path = scrubPageText(r.url, 160);
    const key = `${r.method} ${path}`;
    if (seen.has(key)) continue;
    seen.add(key);
    add('hk:console', 'signal', `request:${key}`, { kind: 'failed-request', method: r.method, url: path, ...(r.status !== undefined ? { status: r.status } : {}) }, `Request ${r.method} ${path} ${r.status !== undefined ? `answered ${String(r.status)}` : 'did not complete'}.`);
  }
  return out;
}
