import { createHash } from 'node:crypto';
import { abstractRoute } from '../abstraction/route-pattern.js';
import type { BrowserDriver } from '../core/driver.js';
import type { JourneyStep, SavePoint } from '../control/types.js';
import type { StepContext } from './types.js';
import { isAllowedUrl } from '../net/origin.js';
import { routeMatches } from './conditions.js';
import { resolveText } from './templates.js';

// Save points: a recorded step can mark a stable screen made from fixture data. A run, a step rerun
// or a session that starts at step n opens the nearest save point at or before n - 1 instead of replaying from step 0.

export interface FoundSavePoint {
  /** The 0-based index of the step that carries the save point. */
  index: number;
  savePoint: SavePoint;
}

/** The nearest save point at or before `beforeIndex` (inclusive), or undefined. */
export function nearestSavePoint(steps: readonly JourneyStep[], beforeIndex: number): FoundSavePoint | undefined {
  for (let i = Math.min(beforeIndex, steps.length - 1); i >= 0; i--) {
    const sp = steps[i]!.savePoint;
    if (sp !== undefined) return { index: i, savePoint: sp };
  }
  return undefined;
}

/** `url` is the address the browser ended on, so a write scope can remember the ids in it. */
export type OpenSavePoint = { ok: true; url: string } | { ok: false; error: 'save_point_unreachable'; message: string };

/**
 * Open a save point's address (its fixture tokens resolved) and check that the browser landed on its route. A route that
 * does not match, an address off the environment, or a page that will not load is `save_point_unreachable`.
 */
export async function openSavePoint(driver: BrowserDriver, sp: SavePoint, opts: Pick<StepContext, 'baseUrl' | 'allowedOrigins' | 'templates'>): Promise<OpenSavePoint> {
  const unreachable = (message: string): OpenSavePoint => ({ ok: false, error: 'save_point_unreachable', message });
  let target: string;
  try {
    const url = resolveText(sp.url, opts.templates);
    target = url.startsWith('/') && !url.startsWith('//') && opts.baseUrl ? new URL(url, opts.baseUrl).toString() : url;
  } catch (err) {
    return unreachable(`the save point address cannot be built: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (opts.allowedOrigins !== undefined && !isAllowedUrl(target, opts.allowedOrigins)) return unreachable(`the save point address ${target} is outside this environment`);
  try {
    await driver.open(target);
    const snap = await driver.snapshot();
    const path = new URL(snap.url, 'http://relative.invalid').pathname;
    if (abstractRoute(snap.url) !== sp.route && !routeMatches(sp.route, path)) {
      return unreachable(`opening the save point loaded ${abstractRoute(snap.url)}, not ${sp.route}`);
    }
    return { ok: true, url: snap.url };
  } catch (err) {
    return unreachable(`the save point could not be opened: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** A deterministic scope-like tag for a run that has no write scope (`{{gen.tag}}` still resolves): `hk` + 6 hex of the run id. */
export function tagFor(runId: string): string {
  return `hk${createHash('sha1').update(runId).digest('hex').slice(0, 6)}`;
}
