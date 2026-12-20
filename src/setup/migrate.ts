import { allProducts, foldOldProducts, oldProducts } from './files.js';
import type { Started } from './process.js';
import { ONE, retireOldRunners, type ServiceManager } from './service.js';
import { readdirSync } from 'node:fs';
import { join } from 'node:path';

// A computer set up when each product had a runner of its own (a service `ai.hoike.runner.<place>` or `hoike-runner-<place>.service`, a product file, a log) is moved to one
// runner serving them all: the product files go into runner.json (each key stays in its file), the one runner is started, and only then are the old ones taken away. Done by
// setup, by `hoike-runner update`, and by an old runner's service the first time it starts as this release. Running it again changes nothing.

export interface MoveDeps {
  dir: string;
  manager: ServiceManager | undefined;
  /** Starts the one runner (setup's, or the service's own). */
  start: () => Promise<Started>;
  /** Stops a runner started without a service, by its pidfile. */
  stop: (pidFile: string) => Promise<boolean>;
  say: (line: string) => void;
  /** The old service whose process is doing this: taken away last, which ends that process. */
  last?: string;
}

/** Whether anything from before one runner served every product is still on this computer. */
export function oldRunnersOf(deps: Pick<MoveDeps, 'dir' | 'manager'>): boolean {
  if (oldProducts(deps.dir).length > 0) return true;
  if ((deps.manager?.installed() ?? []).some((s) => s.id !== ONE)) return true;
  try { return readdirSync(join(deps.dir, 'run')).some((n) => n.endsWith('.pid') && n !== 'runner.pid'); } catch { return false; }
}

/**
 * Moves this computer to one runner. `moved`: it was needed. `started`: the one runner's start, when it was needed; when that failed, the old runners are left as they were,
 * and still work.
 */
export async function moveToOneRunner(deps: MoveDeps): Promise<{ moved: boolean; started?: Started }> {
  if (!oldRunnersOf(deps)) return { moved: false };
  const folded = foldOldProducts(deps.dir);
  if (folded.length > 0) deps.say(`One runner now serves every product on this computer: ${allProducts(deps.dir).map((p) => p.record.productName).join(', ')}. Each keeps its key.`);
  const serves = allProducts(deps.dir).some((p) => p.record.app !== undefined && p.record.paused !== true);
  let started: Started | undefined;
  if (serves) {
    started = await deps.start();
    if (!started.ok) {
      deps.say(`The one runner didn’t start, so the runners from before are left as they were. It said: ${started.said === '' ? '(nothing)' : started.said}`);
      return { moved: true, started };
    }
  }
  for (const line of await retireOldRunners({ manager: deps.manager, dir: deps.dir, stop: deps.stop, ...(deps.last !== undefined ? { last: deps.last } : {}) })) deps.say(`Took away ${line}.`);
  return { moved: true, ...(started !== undefined ? { started } : {}) };
}
