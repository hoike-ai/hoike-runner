/**
 * Why a crawl did not go on from a place. `unsettled`: the page never stopped changing, so its links were not read. `drifted`: the page was another one when it was opened
 * again to click a link with no address. `denied`: the link signs out or acts in one click. `not_opened`: the browser could not open it. `sign_in`: it asked to sign in, though
 * the role was signed in still. `session_lost`: the role was signed in no more, and the crawl ended there.
 */
export const SKIP_REASONS = ['unsettled', 'drifted', 'denied', 'not_opened', 'sign_in', 'session_lost'] as const;
export type SkipReason = (typeof SKIP_REASONS)[number];

export interface Skipped {
  /** Scrubbed (`scrubAddress`): the page's, or where a link that was not followed leads. */
  address: string;
  reason: SkipReason;
  /** The name of the link that was not followed. */
  link?: string | undefined;
}

/** The most a crawl lists. */
export const MAX_SKIPPED = 200;
/** The longest a link's name is in it. */
export const MAX_SKIPPED_TEXT = 500;
