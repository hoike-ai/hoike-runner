import { createHash } from 'node:crypto';
import type { A11ySnapshot, BrowserDriver } from '../core/driver.js';
import type { SavedState } from '../core/browser-state.js';
import { originOf } from '../contract/parts.js';
import { abortableSleep } from '../steps/wait.js';

// A session a person made themselves (`own-window.ts`), and how the runner knows that it works. There is no recipe to ask, so the role's first page is read without the session and
// with it, twice each, and what tells the two apart is kept beside the session: later jobs look for the same.

/** The session a person made no longer signs in, or is not on this computer any more. It says nothing of the app. The message is for a person. */
export class OwnSessionExpired extends Error {
  constructor(role: string) { super(`The sign-in that a person made for the role ${role} on this computer has expired.`); this.name = 'OwnSessionExpired'; }
}

/** The person pressed the button, and the app shows the same page as to anybody. The message is for a person. */
export class SignInDidNotTake extends Error {
  constructor(message: string) { super(message); this.name = 'SignInDidNotTake'; }
}

/** The sign-in works, and it may not be kept: Hoʻike refused it, or there is nothing to keep. The message is for a person. */
export class NotKept extends Error {
  constructor(message: string) { super(message); this.name = 'NotKept'; }
}

/** What a page showed: its address without its query, and its elements, each as a hash of its role and name: a name can be a person's. */
export interface PageLook { address: string; elements: string[] }

/** What tells a signed-in page from a signed-out one, as it was when the person signed in. */
export interface SignedInMarks {
  /** The page that was read. */
  page: string;
  /** Where it led without the session, and with it. Absent: the same, or somewhere else each time. */
  outAddress?: string;
  inAddress?: string;
  /** Elements that were always there without the session and never with it, and the other way round. */
  outOnly: string[];
  inOnly: string[];
}

const MAX_MARKS = 200;

export function lookOf(page: Pick<A11ySnapshot, 'url' | 'elements'>): PageLook {
  let address = page.url;
  try { const u = new URL(page.url); address = `${u.origin}${u.pathname}`; } catch { /* as it is */ }
  return { address, elements: [...new Set(page.elements.map((e) => createHash('sha256').update(`${e.role}\n${e.name ?? ''}`).digest('hex').slice(0, 16)))].sort() };
}

const inBoth = (a: readonly string[], b: readonly string[]): string[] => a.filter((x) => b.includes(x));

/**
 * What tells `signedIn` from `signedOut`, two looks each. Only what both looks of one side share counts, so a clock or a rotating banner is no difference. Undefined: nothing does, so
 * nobody is signed in.
 */
export function marksOf(page: string, signedOut: readonly [PageLook, PageLook], signedIn: readonly [PageLook, PageLook]): SignedInMarks | undefined {
  const steady = ([a, b]: readonly [PageLook, PageLook]): string | undefined => (a.address === b.address ? a.address : undefined);
  const only = (these: readonly [PageLook, PageLook], those: readonly [PageLook, PageLook]): string[] =>
    inBoth(these[0].elements, these[1].elements).filter((x) => !those.some((l) => l.elements.includes(x))).slice(0, MAX_MARKS);
  const [outAddress, inAddress] = [steady(signedOut), steady(signedIn)];
  const marks: SignedInMarks = { page, outOnly: only(signedOut, signedIn), inOnly: only(signedIn, signedOut) };
  if (outAddress !== undefined && inAddress !== undefined && outAddress !== inAddress) return { ...marks, outAddress, inAddress };
  return marks.outOnly.length > 0 || marks.inOnly.length > 0 ? marks : undefined;
}

/** Whether a page is one of a person who is signed in. An app changes, so a page that has nothing of the signed-out one is taken for signed in. */
export function showsSignedIn(look: PageLook, marks: SignedInMarks): boolean {
  if (look.address === marks.outAddress) return false;
  if (look.address === marks.inAddress) return true;
  const share = (of: readonly string[]): number => (of.length === 0 ? 0 : inBoth(of, look.elements).length / of.length);
  const [out, signedIn] = [share(marks.outOnly), share(marks.inOnly)];
  return marks.outOnly.length > 0 && out === 0 ? true : signedIn > out;
}

const READ_MS = 400;
/** A page is steady once it read the same this many times in a row: many apps show themselves for a moment before they send a visitor to the sign-in page. */
const SAME = 3;
const STEADY_MS = 10_000;

/** Reads the page the browser is on until it is steady, or as it is after a while. */
export async function steadyLook(driver: Pick<BrowserDriver, 'snapshot'>, o: { signal?: AbortSignal | undefined; readMs?: number | undefined } = {}): Promise<PageLook> {
  const readMs = o.readMs ?? READ_MS;
  const until = Date.now() + (STEADY_MS / READ_MS) * readMs;
  let last = lookOf(await driver.snapshot());
  for (let same = 1; same < SAME && Date.now() < until && o.signal?.aborted !== true;) {
    await abortableSleep(readMs, o.signal);
    const now = lookOf(await driver.snapshot());
    same = JSON.stringify(now) === JSON.stringify(last) ? same + 1 : 1;
    last = now;
  }
  return last;
}

const hostOf = (origin: string): string => new URL(origin).hostname.toLowerCase();

/** The sites besides the target's that a sign-in used: `own` are the app's, and `others` somebody else's, which are kept only when the person confirms them by name. */
export interface SignInSites { own: string[]; others: string[] }

/**
 * Which sites are the app's own: those on its hosts, whatever the port, and those on its own domain that the sign-in went through, or that hold a cookie though no page of theirs was
 * shown (some providers renew the session with a cookie on their own subdomain of the app's domain). Which domain is the app's own the browser says: it takes a cookie for a whole domain only when that is
 * one owner's. Where nothing says so, the site is somebody else's.
 */
export function sitesOf(state: SavedState, appOrigins: readonly string[], followed: readonly string[]): SignInSites {
  const hosts = appOrigins.map(hostOf);
  const cookieDomains = state.cookies.map((c) => c.domain.toLowerCase());
  const domains = [...new Set(cookieDomains.filter((d) => d.startsWith('.') && d.slice(1).includes('.') && hosts.some((h) => `.${h}`.endsWith(d))))];
  const owned = (host: string): boolean => hosts.includes(host) || domains.some((d) => `.${host}`.endsWith(d));
  const beside = cookieDomains.filter((d) => !d.startsWith('.') && !hosts.includes(d) && owned(d)).map((d) => originOf(`https://${d}`)).filter((o): o is string => o !== undefined);
  const used = [...new Set([...followed, ...beside])].filter((o) => !appOrigins.includes(o));
  return { own: used.filter((o) => owned(hostOf(o))), others: used.filter((o) => !owned(hostOf(o))) };
}
