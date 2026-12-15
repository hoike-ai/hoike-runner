import type { A11ySnapshot, BrowserDriver } from '../core/driver.js';
import { renderTree } from '../review/measure/tree-text.js';
import { runSessionChecks } from '../review/measure/session-checks.js';
import type { ExtraName, ScreenExtras } from '../steps/types.js';

// The opt-in extras of a look or a step: network, console, storage and the whole accessibility tree. Each is a
// driver read, already scrubbed there (no bodies, no auth values). A driver that cannot give one, or a read that fails, is said
// plainly in `unavailable`: an extra is never silently missing.

type Unavailable = NonNullable<ScreenExtras['unavailable']>;

/** Reads the extras asked for. `network` and `console` are "since the last read": reading empties them. */
export async function readExtras(driver: BrowserDriver, snapshot: A11ySnapshot, extras: readonly ExtraName[] | undefined, describeError: (err: unknown) => string): Promise<ScreenExtras> {
  const want = new Set(extras ?? []);
  const out: ScreenExtras = {};
  const unavailable: Unavailable = [];
  const read = async <T>(name: ExtraName, fn: (() => Promise<T>) | undefined, put: (v: T) => void): Promise<void> => {
    if (!want.has(name)) return;
    if (fn === undefined) {
      unavailable.push({ extra: name, reason: 'this browser cannot give it' });
      return;
    }
    try {
      put(await fn());
    } catch (err) {
      unavailable.push({ extra: name, reason: describeError(err) });
    }
  };
  await read('network', driver.readNetwork && (() => driver.readNetwork!({ clear: true })), (r) => { out.network = r.requests; });
  await read('console', driver.readConsole && (() => driver.readConsole!({ clear: true })), (r) => {
    out.console = [...r.messages, ...r.errors.map((e) => ({ level: 'pageerror', text: e.text }))];
  });
  await read('storage', driver.readStorage && (() => driver.readStorage!()), (r) => { out.storage = r; });
  if (want.has('snapshot')) out.snapshot = renderTree(snapshot);
  // The measurement bundle on the page as it is. Nothing is stored (a recorded run with `capture: "review"` stores).
  if (want.has('checks')) {
    if (driver.reviewBatch === undefined) unavailable.push({ extra: 'checks', reason: 'this browser cannot run the measurement bundle' });
    else {
      try {
        out.checks = await runSessionChecks(driver, snapshot);
      } catch (err) {
        unavailable.push({ extra: 'checks', reason: describeError(err) });
      }
    }
  }
  if (unavailable.length > 0) out.unavailable = unavailable;
  return out;
}

export { renderTree };
