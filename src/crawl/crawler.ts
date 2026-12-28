import type { A11ySnapshot, BrowserDriver, Landmark } from '../core/driver.js';
import { PageUnsettledError } from '../medium/browser/settle.js';
import { isAllowedUrl } from '../net/origin.js';
import { identify, type IdentifiedElement } from '../screens/identity.js';
import { linkLeavesEnvironment } from '../screens/link-guard.js';
import { OutsideEnvironmentError } from '../screens/origin-guard.js';
import { isDenied } from './deny.js';
import { Frontier, addressKey, budgetsOf } from './frontier.js';
import { asksToSignIn, isSignInAddress } from './signed-out.js';
import { MAX_SKIPPED, type SkipReason, type Skipped } from './skipped.js';

/** A link of a page: its identity parts (region/ordinal only when the page gave them). */
export interface CrawlVia {
  role: string;
  name?: string;
  region?: Landmark[];
  ordinal?: number;
}

/** One page: an address the crawl was at, and what was there. Nothing here is scrubbed. */
export interface CrawledPage {
  /** 0-based, in the order they were found. */
  order: number;
  snapshot: A11ySnapshot;
  /** What it counts for (`budgetsOf`). */
  budget: string;
  /** Where it leads, inside the environment: a link's address, or where a click led. */
  links: Array<{ to: string; element: CrawlVia }>;
}

export interface CrawlOptions {
  /** Opened first, in this order. One crawl, however many there are: no address is opened twice, and the limits are for all of them. */
  startUrls: readonly string[];
  maxPages?: number;
  /** How many links from a start address a page may be. Absent: any number. */
  maxDepth?: number;
  /**
   * Live crawls: a link is followed only if its address is on one of these origins. The address is read
   * before that, so a page outside the environment (e.g. a footer link to production) is never loaded.
   */
  allowedOrigins?: readonly string[];
  /** Which addresses share a budget. Absent: those of one shape. */
  budgetOf?: (address: string) => string;
  /** The crawl is of a role that signed in, so a page that asks to sign in may mean that the session is gone. */
  signedIn?: boolean;
  /** A time, by `now`, after which nothing more is opened. */
  deadline?: number;
  now?: () => number;
  /** Stop before the next page is opened. */
  signal?: AbortSignal;
  /** A new page, while the browser is still on it. Its links may not all be known yet. An error ends the crawl. */
  onPage?(page: CrawledPage): Promise<void> | void;
  /** All is known of a page: its links with no address were clicked, or never will be. Every page gets here, also when the crawl ends in an error. */
  onDone?(page: CrawledPage): Promise<void> | void;
}

/** Why a crawl stopped before it had seen everything. */
export type CrawlEndReason = 'page_limit' | 'time_limit' | 'session_lost';

export interface CrawlFound {
  /** Where it did not go on from, in the order it came there. Their addresses are not scrubbed. */
  skipped: Skipped[];
  ended?: CrawlEndReason;
  /** With `session_lost`: the address that showed it. */
  signedOutAt?: string;
}

/** A page, and what the crawl keeps of it for itself. */
interface Held extends CrawledPage {
  key: string;
  depth: number;
  /** Its links with no address that are still to be clicked. */
  clicks: number;
  known: Set<string>;
  /** It was another page when it was opened again, so nothing more is clicked there. */
  drifted?: true;
}

/** A link with no address: only a click says where it leads. */
interface Click { page: Held; link: IdentifiedElement }

interface Landing {
  snap: A11ySnapshot;
  /** False: the page was still changing when it was read. */
  settled: boolean;
}

/** The most pages of a crawl that names no limit. */
const DEFAULT_MAX_PAGES = 50;

function originOf(url: string): string | undefined {
  try {
    return new URL(url).origin;
  } catch {
    return undefined;
  }
}

const regionKey = (r: Landmark[] | undefined): string => (r === undefined ? '?' : JSON.stringify(r.map((l) => [l.role, l.name ?? ''])));

/** The same element in a fresh snapshot: role, name, full region and ordinal all equal. */
function sameIdentity(a: IdentifiedElement, b: IdentifiedElement): boolean {
  return a.role === b.role && a.name === b.name && regionKey(a.region) === regionKey(b.region) && a.ordinal === b.ordinal;
}

function viaOf(e: IdentifiedElement): CrawlVia {
  return {
    role: e.role,
    ...(e.name !== undefined ? { name: e.name } : {}),
    ...(e.region !== undefined ? { region: e.region } : {}),
    ...(e.ordinal !== undefined ? { ordinal: e.ordinal } : {}),
  };
}

/**
 * Read-only breadth-first crawler. Follows ONLY navigation links (role 'link'); never types, fills,
 * selects, or submits, and stays away from links that sign out or act in one click (`deny.ts`).
 *
 * A page is an address. On each it reads every link's address once, and opens each address once. Only a
 * link with no address is clicked, from its page opened again, and the page it leads to is then opened by
 * its address like any other. A click that stays on the page adds the links it shows. Pages on other
 * origins than the start addresses' are never opened. Bounded by `maxPages` and the deadline, which are
 * spent on variety (`Frontier`).
 */
export async function crawl(driver: BrowserDriver, opts: CrawlOptions): Promise<CrawlFound> {
  const { allowedOrigins, startUrls } = opts;
  const maxPages = opts.maxPages ?? DEFAULT_MAX_PAGES;
  const maxDepth = opts.maxDepth ?? Infinity;
  const now = opts.now ?? Date.now;
  const budgetOf = opts.budgetOf ?? budgetsOf();
  // Empty when the start addresses are relative (no parseable origin), as unit tests' are: then there is no origin constraint.
  const homes = new Set(startUrls.flatMap((u) => originOf(u) ?? []));
  const isHome = (url: string): boolean => homes.size === 0 || homes.has(originOf(url) ?? '');
  const isAway = (url: string): boolean => allowedOrigins !== undefined && !isAllowedUrl(url, allowedOrigins);

  const pages = new Map<string, Held>();
  /** Pages whose links are not all known, in the order they were found. */
  const open = new Set<Held>();
  const frontier = new Frontier<Click>(budgetOf);
  const skipped = new Map<string, Skipped>();

  const late = (): boolean => opts.deadline !== undefined && now() >= opts.deadline;
  const over = (): boolean => late() || opts.signal?.aborted === true;
  const full = (): boolean => pages.size >= maxPages;
  /** Links or start addresses were left unread. */
  let cut = false;

  /** `once`: what is listed one time only. Absent: the place. */
  const skip = (reason: SkipReason, address: string, link?: string, once = addressKey(address)): void => {
    const key = JSON.stringify([reason, once]);
    if (skipped.has(key) || skipped.size >= MAX_SKIPPED) return;
    skipped.set(key, { address, reason, ...(link !== undefined ? { link } : {}) });
  };

  const done = async (page: Held): Promise<void> => {
    if (open.delete(page)) await opts.onDone?.(page);
  };

  /** Goes somewhere, and reads the page. Undefined: the browser could not go there. One that no longer answers ends the crawl. */
  const go = async (move: () => Promise<void>): Promise<Landing | undefined> => {
    let settled = true;
    try {
      await move();
    } catch (err) {
      if (!(err instanceof PageUnsettledError)) {
        await driver.snapshot().catch(() => { throw err; });
        return undefined;
      }
      settled = false;
    }
    return { snap: await driver.snapshot(), settled };
  };

  /** Where a link leads. Undefined: outside, or nobody can tell. */
  const addressOf = async (ref: string): Promise<{ href?: string | undefined } | undefined> => {
    if (allowedOrigins === undefined) return { href: await driver.hrefOf?.(ref).catch(() => undefined) };
    const link = await linkLeavesEnvironment(driver, ref, allowedOrigins);
    return link.leaves ? undefined : { href: link.href };
  };

  /** A link of the page leads to `to`. */
  const leads = (page: Held, link: IdentifiedElement, to: string): void => {
    // A link to a place on the page leads nowhere, and `#` is a button in a link's clothes.
    if (addressKey(to) === page.key) return;
    if (isDenied({ name: link.name, address: to })) {
      skip('denied', to, link.name, budgetOf(to));
      // Another link may lead there under a harmless name.
      frontier.drop(to);
      return;
    }
    const element = viaOf(link);
    const known = JSON.stringify([to, element]);
    if (!page.known.has(known)) {
      page.known.add(known);
      page.links.push({ to, element });
    }
    if (isHome(to) && page.depth < maxDepth) frontier.add(to, page.depth + 1);
  };

  /** Every link by IDENTITY (role + name + region + ordinal), not by name: two links named alike in different places are two. `clicked`: the page shows what a click opened, and what has no address there is not clicked in turn. */
  const readLinks = async (page: Held, snap: A11ySnapshot, clicked = false): Promise<void> => {
    for (const link of identify(snap.elements).filter((e) => e.role === 'link')) {
      if (over()) {
        cut = true;
        return;
      }
      const at = await addressOf(link.ref);
      if (at === undefined) continue;
      if (at.href !== undefined) {
        leads(page, link, at.href);
        continue;
      }
      if (isDenied({ name: link.name })) {
        // Listed once for its name, not for every page that has it.
        skip('denied', page.snapshot.url, link.name, `named ${link.name ?? ''}`);
        continue;
      }
      // With no name either, nothing says what a click would do.
      if (clicked || link.name === undefined || page.depth >= maxDepth) continue;
      page.clicks++;
      frontier.addClick({ page, link });
    }
  };

  const arrive = async ({ snap, settled }: Landing, depth: number, asked: string): Promise<void> => {
    if (!isHome(snap.url)) {
      skip('not_opened', asked);
      return;
    }
    const key = addressKey(snap.url);
    frontier.reached(snap.url, asked);
    if (pages.has(key)) return;
    const page: Held = { order: pages.size, snapshot: snap, budget: budgetOf(snap.url), links: [], key, depth, clicks: 0, known: new Set() };
    pages.set(key, page);
    open.add(page);
    // Before anyone else looks at the page: a measurement scrolls it, and the refs are this snapshot's.
    if (settled) await readLinks(page, snap);
    else skip('unsettled', snap.url);
    await opts.onPage?.(page);
    if (page.clicks === 0) await done(page);
  };

  let canTell = opts.signedIn === true;
  let signedOutAt: string | undefined;
  /** Whether the page asks to sign in instead of being what was asked for. The first start address then tells whether that page alone does, or the session is gone. */
  const turnedAway = async (snap: A11ySnapshot, asked: string, link?: string): Promise<boolean> => {
    const away = isAway(snap.url);
    if (!canTell || !(away || (asksToSignIn(snap) && !isSignInAddress(asked)))) return false;
    const again = await go(() => driver.open(startUrls[0]!));
    if (again !== undefined && (isAway(again.snap.url) || asksToSignIn(again.snap))) {
      signedOutAt = asked;
      skip('session_lost', asked, link);
      return true;
    }
    if (away) return false; // a link that leads out of the environment by way of an address in it
    skip('sign_in', asked, link);
    return true;
  };

  const click = async ({ page, link }: Click): Promise<void> => {
    const { url, sig } = page.snapshot;
    const back = await go(() => driver.open(url));
    if (back !== undefined && await turnedAway(back.snap, url)) return;
    const same = back !== undefined && addressKey(back.snap.url) === page.key && back.snap.sig === sig;
    const target = same ? identify(back.snap.elements).find((e) => sameIdentity(e, link)) : undefined;
    if (!same) page.drifted = true;
    if (target === undefined) {
      skip('drifted', url, same ? link.name : undefined);
      return;
    }
    const at = await addressOf(target.ref);
    if (at === undefined) return;
    if (at.href !== undefined) {
      leads(page, link, at.href);
      return;
    }
    const landing = await go(() => driver.dispatch({ kind: 'click', target: { ref: target.ref } }));
    if (landing === undefined) skip('not_opened', url, link.name);
    else if (await turnedAway(landing.snap, url, link.name)) return;
    else if (addressKey(landing.snap.url) !== page.key) {
      if (!isAway(landing.snap.url)) leads(page, link, landing.snap.url);
    } else if (landing.settled) await readLinks(page, landing.snap, true);
    else skip('unsettled', url, link.name);
  };

  const walk = async (): Promise<void> => {
    for (const [i, url] of startUrls.entries()) {
      if (i > 0 && (over() || full())) {
        cut = true;
        return;
      }
      if (pages.has(addressKey(url))) continue;
      frontier.start(url);
      // A start address that can't be opened, or that leads elsewhere, is the asker's to put right: the crawl ends.
      const settled = await driver.open(url).then(() => true, (err: unknown) => { if (err instanceof PageUnsettledError) return false; throw err; });
      const snap = await driver.snapshot();
      if (isAway(snap.url)) throw new OutsideEnvironmentError('opening', snap.url);
      if (allowedOrigins !== undefined) homes.add(originOf(snap.url)!);
      if (i === 0) {
        if (canTell && isSignInAddress(snap.url) && !isSignInAddress(url)) {
          signedOutAt = url;
          skip('session_lost', url);
          return;
        }
        // An app whose start page has the sign-in on it, for everyone, tells nothing.
        canTell &&= !asksToSignIn(snap);
      } else if (await turnedAway(snap, url)) {
        if (signedOutAt !== undefined) return;
        continue;
      }
      await arrive({ snap, settled }, 0, url);
    }
    while (!over() && !full()) {
      const next = frontier.next();
      if (next === undefined) return;
      if ('open' in next) {
        const { address, depth } = next.open;
        const landing = await go(() => driver.open(address));
        if (landing === undefined) skip('not_opened', address);
        else if (!(await turnedAway(landing.snap, address))) await arrive(landing, depth, address);
      } else {
        const { page } = next.click;
        if (page.drifted !== true) await click(next.click);
        page.clicks--;
        if (page.clicks === 0) await done(page);
      }
      if (signedOutAt !== undefined) return;
    }
  };

  try {
    await walk();
  } finally {
    for (const page of [...open]) await done(page);
  }
  const left = cut || frontier.waits;
  const ended = signedOutAt !== undefined ? 'session_lost' : !left || opts.signal?.aborted === true ? undefined : full() ? 'page_limit' : 'time_limit';
  return { skipped: [...skipped.values()], ...(ended !== undefined ? { ended } : {}), ...(signedOutAt !== undefined ? { signedOutAt } : {}) };
}
