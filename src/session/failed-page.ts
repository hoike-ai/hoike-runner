import { originOf } from '../contract/parts.js';
import { SIGN_IN_PAGE_LIMITS, type SignInPage } from '../contract/result.js';
import type { BrowserDriver } from '../core/driver.js';
import { takePicture, type TakenPicture } from '../job/picture.js';
import { redactText, scrubAddress } from '../replay/scrub.js';

// A sign-in runs before the job's first step, in a browser that is closed when it fails, so no step keeps what its page showed. This looks at it while it is still there.

/** The page a sign-in failed on, and its picture before it is sent. */
export type FailedPage = Omit<SignInPage, 'picture'> & { taken: TakenPicture | { error: string } };

/** A browser that answers slowly holds the result up no longer than this. */
const LOOK_MS = 20_000;

const linesOf = (texts: readonly string[], most: number): string[] =>
  [...new Set(texts.map((t) => redactText(t, SIGN_IN_PAGE_LIMITS.chars)).filter((t) => t.trim() !== ''))].slice(0, most);

/**
 * What the page shows now. `driver` is the one with the secrets wall around it: a saved value is out of every text, and a page that shows a password or secret of the sign-in, typed or not, has no picture.
 * `sites`: where the sign-in may be. Of a page anywhere else only the address is told. Evidence only: it never throws, and answers undefined when there is no page to tell of.
 */
export async function failedPage(driver: BrowserDriver, sites: readonly string[], lookMs = LOOK_MS): Promise<FailedPage | undefined> {
  let seen: FailedPage | undefined;
  const look = async (): Promise<void> => {
    const snapshot = await driver.snapshot();
    const origin = originOf(snapshot.url);
    if (origin === undefined) return;
    const address = scrubAddress(snapshot.url);
    if (!sites.includes(origin)) {
      seen = { address, text: [], alerts: [], taken: { error: 'no picture was taken: the page is on a site this job may not open' } };
      return;
    }
    const read: FailedPage = {
      address, text: linesOf((snapshot.text ?? []).map((t) => t.text), SIGN_IN_PAGE_LIMITS.text), alerts: linesOf((snapshot.messages ?? []).map((m) => m.text), SIGN_IN_PAGE_LIMITS.alerts),
      taken: { error: 'the browser took too long to take a picture' },
    };
    seen = read;
    const title = (await driver.inspect?.({ what: 'title' }).catch(() => undefined))?.value;
    const [said] = typeof title === 'string' ? linesOf([title], 1) : [];
    seen = { ...read, ...(said !== undefined ? { title: said } : {}) };
    const taken = await takePicture(driver, snapshot, { boxes: false });
    // It may have moved on meanwhile, to a page that no picture may be of.
    const after = originOf((await driver.snapshot()).url);
    seen = { ...seen, taken: after !== undefined && sites.includes(after) ? taken : { error: 'no picture was kept: the page moved on while it was taken' } };
  };
  let timer: NodeJS.Timeout | undefined;
  await Promise.race([look().catch(() => undefined), new Promise<void>((r) => { timer = setTimeout(r, lookMs); })]);
  clearTimeout(timer);
  return seen;
}
