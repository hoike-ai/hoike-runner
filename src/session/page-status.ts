import type { BrowserDriver } from '../core/driver.js';

/** The app does not answer from here. The message says what to do about it. */
export class Unreachable extends Error {
  constructor(message: string, cause?: unknown) { super(message, { cause }); this.name = 'Unreachable'; }
}

/** The page's own answer: 0 when the browser can't say. */
const STATUS = `(function () { var n = performance.getEntriesByType('navigation')[0]; return n && n.responseStatus ? n.responseStatus : 0; })()`;

/** The status the app answered the page with, when it is an error of the server's. The runner's own proxy answers 502 for an address that did not answer it, so both read the same. */
export async function serverErrorOf(driver: BrowserDriver): Promise<number | undefined> {
  const [status] = await driver.reviewBatch?.([{ kind: 'eval', script: STATUS }]) ?? [];
  return status?.ok === true && typeof status.value === 'number' && status.value >= 500 ? status.value : undefined;
}
