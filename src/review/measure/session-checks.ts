import type { A11ySnapshot, BrowserDriver, ReviewCommand } from '../../core/driver.js';
import { reviewBatchOptions } from '../batch-budget.js';
import type { JsonValue } from '../contracts/common.js';
import { deviceClassOf } from '../contracts/device.js';
import type { Observation, ObservationOutcome } from '../contracts/observation.js';
import { loadBundle, type MeasureBundle, type MeasureOptions } from './bundle.js';
import { builtInCatalog, type CheckCatalog } from './catalog.js';
import { readElements } from './elements.js';
import { makeFingerprinter } from './fingerprint.js';
import { identityIndexFrom, mapBundleResult } from './map-result.js';
import { parseBundleResult } from './result.js';

// An agent authoring a journey asks for the extra `checks` on `get_session_screen` or `take_step`, and sees the small tap targets, the
// zooming inputs and the rest as it goes. The bundle runs on the page as it is (no scroll, no screenshots); nothing is stored.

export interface SessionObservation {
  check: string;
  outcome: ObservationOutcome;
  identity?: string;
  summary: string;
  value?: JsonValue;
}

export interface SessionChecks {
  /** `hoike-measure@<hash8>`. */
  bundleVersion: string;
  axeVersion: string;
  deviceClass: string;
  ms: number;
  /** Fails, incompletes, signals and timeouts, worst first, at most 60. */
  observations: SessionObservation[];
  /** What was left out of the list: checks that found nothing (counted), and the ones that did not run, with why. */
  passed: number;
  skipped: Array<{ check: string; reason: string }>;
  /** True when the list was cut at 60. */
  truncated?: boolean;
}

const ORDER: Record<ObservationOutcome, number> = { fail: 0, timeout: 1, incomplete: 2, signal: 3, 'pass-summary': 4 };
const MAX = 60;

export async function runSessionChecks(
  driver: BrowserDriver,
  snapshot: A11ySnapshot,
  opts: { bundle?: MeasureBundle; catalog?: CheckCatalog; axe?: boolean; budgetMs?: number } = {},
): Promise<SessionChecks> {
  if (driver.reviewBatch === undefined) throw new Error('this browser cannot run the measurement bundle');
  const bundle = opts.bundle ?? loadBundle();
  const catalog = opts.catalog ?? builtInCatalog;
  const t0 = Date.now();
  const measure: MeasureOptions = { deviceClass: 'auto', budgetMs: opts.budgetMs ?? 3000, ...(opts.axe === false ? { axe: false } : {}) };
  // The batch has a watchdog allowance of its own, sized to the bundle's time box, so a slow page is slow and never "stuck"; the bundle stops itself inside it.
  const commands: ReviewCommand[] = [{ kind: 'eval', script: bundle.programFor(measure), budgetMs: (measure.budgetMs ?? 3000) + 1500 }];
  const [answer] = await driver.reviewBatch(commands, reviewBatchOptions(commands));
  if (answer?.ok !== true) throw new Error(`the measurement bundle did not run: ${answer?.ok === false ? answer.error : 'no answer'}`);
  const result = parseBundleResult(answer.value);
  if (result === undefined) throw new Error('the measurement bundle did not answer');
  const touch = /Mobi|iPhone|iPad|Android/.test(result.ua);
  const deviceClass = result.deviceClass ?? deviceClassOf(result.viewport.w, touch);
  const elements = await readElements(driver, snapshot, result.viewport.scrollY);
  const fingerprint = makeFingerprinter({ productId: 'session', screenKey: snapshot.url.replace(/^https?:\/\/[^/]+/, '').split('?')[0] ?? '/', deviceClass });
  const mapped = mapBundleResult(result, { deviceClass, catalog, fingerprint, identities: identityIndexFrom(elements) });
  const list = mapped.observations.filter((o: Observation) => o.outcome !== 'pass-summary');
  list.sort((a, b) => ORDER[a.outcome] - ORDER[b.outcome]);
  return {
    bundleVersion: result.version,
    axeVersion: result.axe?.version ?? '',
    deviceClass,
    ms: Date.now() - t0,
    observations: list.slice(0, MAX).map((o): SessionObservation => ({ check: o.check, outcome: o.outcome, ...(o.identity !== undefined ? { identity: o.identity } : {}), summary: o.summary ?? o.check, ...(o.value !== undefined && o.outcome !== 'signal' ? { value: o.value } : {}) })),
    passed: mapped.observations.length - list.length,
    skipped: mapped.skipped,
    ...(list.length > MAX ? { truncated: true } : {}),
  };
}
