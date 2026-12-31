import type { BrowserDriver } from '../core/driver.js';
import { matchedNothing } from '../medium/browser/cli.js';
import { isAllowedUrl } from '../net/origin.js';
import { withoutQuery } from '../net/refused-address.js';

export interface LinkCheck {
  /** True when clicking would (or might) load a page outside the allowed origins. */
  leaves: boolean;
  href?: string;
  why?: string;
  /** Set when the target matches no element, so there is no link to judge: the caller fails with this error, and never clicks. */
  noMatch?: unknown;
}

/**
 * Read where a target would navigate BEFORE clicking it. With an allowlist (live runs) this fails
 * closed: a driver that cannot read the address, or a read that errors, counts as "leaves".
 * Without an allowlist (fixture runs) nothing is restricted. A target with no href is allowed.
 */
export async function linkLeavesEnvironment(
  driver: Pick<BrowserDriver, 'hrefOf'>,
  ref: string,
  allowedOrigins: readonly string[] | undefined,
): Promise<LinkCheck> {
  if (allowedOrigins === undefined) return { leaves: false };
  if (!driver.hrefOf) return { leaves: true, why: 'the browser driver cannot read where this link goes' };
  let href: string | undefined;
  try {
    href = await driver.hrefOf(ref);
  } catch (err) {
    if (matchedNothing(err)) return { leaves: true, noMatch: err };
    return { leaves: true, why: `could not read where this link goes (${err instanceof Error ? err.name : 'error'})` };
  }
  if (href === undefined) return { leaves: false };
  return isAllowedUrl(href, allowedOrigins) ? { leaves: false, href } : { leaves: true, href, why: `it leads to ${withoutQuery(href)}` };
}
