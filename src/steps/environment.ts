import type { BrowserDriver } from '../core/driver.js';
import { scrubUrl } from '../replay/scrub.js';
import { isAllowedUrl } from '../net/origin.js';
import { withoutQuery } from '../net/refused-address.js';

// The origin fence at the start of a step and of a look. Every other origin check runs at the moment a
// command is given or just after a step; the page can still move later (a redirect after an awaited call, a setTimeout). So a step
// never ACTS on a page it finds off the environment: it is refused, and the browser is sent back to the base address.

/**
 * True when `url` is a loaded page that is not on the environment. A blank page and the browser's own error page hold nothing a step
 * could act on, and a context with no allowed origins (a fixture run) has no environment to leave.
 */
export function isOffEnvironment(url: string, allowedOrigins: readonly string[] | undefined): boolean {
  if (allowedOrigins === undefined) return false;
  if (url === '' || url === 'about:blank' || url.startsWith('chrome-error:')) return false;
  return !isAllowedUrl(url, allowedOrigins);
}

/** Opens the environment's base address. Returns it, or undefined when there is none or the browser could not open it. */
export async function sendBack(driver: Pick<BrowserDriver, 'open'>, ctx: { baseUrl?: string | undefined; allowedOrigins?: readonly string[] | undefined }): Promise<string | undefined> {
  const base = ctx.baseUrl !== undefined && ctx.baseUrl !== '' ? ctx.baseUrl : ctx.allowedOrigins?.[0];
  if (base === undefined) return undefined;
  try {
    await driver.open(base);
    return base;
  } catch {
    return undefined;
  }
}

/** The words for a page found off the environment. `back` is where the browser was sent, when it could be. */
export function offEnvironmentMessage(url: string, back: string | undefined, what: 'step' | 'look'): string {
  const where = scrubUrl(withoutQuery(url), 120);
  const done = what === 'step' ? 'nothing was done and ' : '';
  return `the page had left this environment (${where}), so ${done}${back !== undefined ? `the browser was sent back to ${scrubUrl(back, 120)}` : 'the browser could not be sent back; open an address on this environment'}`;
}
