import type { BrowserDriver } from '../core/driver.js';
import { inboxWantIn } from '../control/step-schema.js';
import { RunnerSaid } from '../core/runner-said.js';
import { forwardOptional } from '../medium/browser/forward.js';
import { isAllowedUrl, rawAddressPositions, resolveNavigateTarget, resolveRawAddress } from '../net/origin.js';
import { withoutQuery } from '../net/refused-address.js';
import { linkLeavesEnvironment } from './link-guard.js';

/** The browser was to load `url`, which is off the environment. The message has no query: it can hold a secret. */
export class OutsideEnvironmentError extends Error {
  constructor(what: 'opening' | 'navigating to', public readonly url: string, shown = url) {
    super(`${what} "${withoutQuery(shown)}" is outside this environment, so it was not performed`);
    this.name = 'OutsideEnvironmentError';
  }
}

/** What the guard refused, in its own words. No address in them has a query. */
export class GuardRefusedError extends Error {}

/** Whether an error is this guard's refusal: words for a person, which quote nothing of the page. */
export const isGuardRefusal = (err: unknown): boolean => err instanceof OutsideEnvironmentError || err instanceof GuardRefusedError || err instanceof BotCheckError;

/** Options of the origin guard. */
export interface OriginGuardOptions {
  /**
   * The origins of the identity provider's hosted pages. They must ALSO be in `allowedOrigins` (the caller adds them, and only when the browser's in-page
   * guard is verified to hold a page on one of them read-only: nothing unsafe leaves it, no form submits). Here they mean one more thing: on such a page a step never
   * interacts with a bot check.
   */
  identityOrigins?: readonly string[];
}

/** True when `url` is a page of one of the identity provider's origins. */
export function onIdentityPage(url: string | undefined, identityOrigins: readonly string[]): boolean {
  if (url === undefined || url === '' || identityOrigins.length === 0) return false;
  try {
    return identityOrigins.includes(new URL(url).origin);
  } catch {
    return false;
  }
}

/** Thrown for a step that would interact with a page that shows a bot check. Hoʻike reads the page, reports the check (the gap reason `bot_check`), and stops. */
export class BotCheckError extends Error {
  constructor(public readonly signal: string) {
    super(`bot_check: the page shows a bot check (${signal}); Hoʻike never interacts with one, so this step was not performed`);
    this.name = 'BotCheckError';
  }
}

/** The actions that would touch a bot check's page: everything but moving on, waiting and reading. */
const READS_AND_MOVES: ReadonlySet<string> = new Set(['navigate', 'wait', 'scroll', 'hover', 'back', 'forward']);

/**
 * Backstop at the driver layer for every live path that makes the browser load an address
 * (journeys, crawls, live sessions): `open`, `navigate`, and a click whose
 * link leads elsewhere are refused unless the address is on one of `allowedOrigins`. back/forward and
 * the rest pass through. A relative navigate path is resolved against `baseUrl` before dispatch.
 * Wrap the driver AFTER sign-in: authentication legitimately visits the identity provider.
 */
export function withOriginGuard(inner: BrowserDriver, allowedOrigins: readonly string[], baseUrl: string, refuse?: (url: string) => string | undefined, opts: OriginGuardOptions = {}): BrowserDriver {
  const identity = opts.identityOrigins ?? [];
  // Where the browser last was, to know whether a step is about to act on an identity provider's page. Read from every snapshot (a step starts with one).
  let lastUrl: string | undefined;
  // A bot check on an identity provider's page is never touched, by a typed step, a raw command or a script alike. Typing into the page's own fields is allowed, so only
  // a page that shows a check is refused.
  const refuseBotCheck = async (): Promise<void> => {
    if (identity.length === 0 || !onIdentityPage(lastUrl, identity) || inner.detectBotCheck === undefined) return;
    const check = await inner.detectBotCheck().catch(() => undefined);
    if (check?.found === true) throw new BotCheckError(check.signal ?? 'a challenge');
  };
  /** An address the adapter refuses outright, on top of the environment's origins. */
  const refused = (what: string, url: string): void => {
    const why = refuse?.(url);
    if (why !== undefined) throw new GuardRefusedError(`${what} was refused: ${why}`);
  };
  // The step executor reads where a link goes before it clicks (to say so in the outcome); the click that follows must not read it a
  // second time (each read is a browser command). The answer is kept for that one click, for a few seconds, and dropped by any command
  // that could change the page, so a link is never trusted on an old read.
  let seen: { ref: string; at: number; answer: { href: string | undefined } | { error: unknown } } | undefined;
  const forget = (): void => { seen = undefined; };
  // A script or raw command can open a popup that is still blank when the sweep after it looks, and loads another origin a moment
  // later. So the next read (the start of the next step) looks once more. A session that ran no script costs nothing.
  let sweepNext = false;
  const hrefOf = inner.hrefOf
    ? async (ref: string): Promise<string | undefined> => {
        try {
          const href = await inner.hrefOf!(ref);
          seen = { ref, at: Date.now(), answer: { href } };
          return href;
        } catch (error) {
          seen = { ref, at: Date.now(), answer: { error } };
          throw error;
        }
      }
    : undefined;
  /** What `hrefOf` said for this ref a moment ago, as a driver that can only answer that. */
  const remembered = (ref: string): Pick<BrowserDriver, 'hrefOf'> => {
    const s = seen;
    seen = undefined;
    if (s === undefined || s.ref !== ref || Date.now() - s.at > 5_000) return inner;
    return { hrefOf: async () => { if ('error' in s.answer) throw s.answer.error; return s.answer.href; } };
  };
  return {
    ...inner,
    open: async (url) => {
      if (!isAllowedUrl(url, allowedOrigins)) throw new OutsideEnvironmentError('opening', url);
      refused(`opening "${withoutQuery(url)}"`, url);
      forget();
      lastUrl = url;
      return inner.open(url);
    },
    applyAuth: (state) => inner.applyAuth(state),
    snapshot: async (opts) => {
      forget(); // a new read can renumber the refs
      if (sweepNext) {
        sweepNext = false;
        await closeStrayTabs(inner, allowedOrigins).catch(() => 0);
      }
      const snap = await inner.snapshot(opts);
      lastUrl = snap.url;
      // A page the browser reached by itself (a row that navigates by script, a redirect) is still refused: it is sent back, not read on.
      const why = refuse?.(snap.url);
      if (why !== undefined) {
        forget();
        await inner.open(baseUrl).catch(() => undefined);
        throw new GuardRefusedError(`the page the browser is on (${withoutQuery(snap.url).slice(0, 120)}) was refused: ${why}; the browser was sent back to ${baseUrl}`);
      }
      return snap;
    },
    close: () => inner.close(),
    dispatch: async (event) => {
      if (event.kind === 'navigate') {
        forget();
        // A mail's link is known only to the wall below, which holds it to the environment's own addresses. Where it led is judged by the next read, as after any navigation.
        if (inboxWantIn(event) !== undefined) { lastUrl = undefined; return inner.dispatch(event); }
        const target = resolveNavigateTarget(event.payload, baseUrl);
        if (!isAllowedUrl(target, allowedOrigins)) throw new OutsideEnvironmentError('navigating to', target);
        refused(`navigating to "${withoutQuery(target)}"`, target);
        lastUrl = target;
        return inner.dispatch({ ...event, payload: target });
      }
      if (!READS_AND_MOVES.has(event.kind)) await refuseBotCheck();
      if (event.kind === 'click' && event.target) {
        // Where the link goes is read once, and the click that follows uses that answer.
        if (refuse !== undefined && hrefOf !== undefined) {
          const href = await hrefOf(event.target.ref).catch(() => undefined);
          if (href !== undefined) refused('the click, whose link leads to ' + `"${withoutQuery(href).slice(0, 120)}",`, href);
        }
        const link = await linkLeavesEnvironment(remembered(event.target.ref), event.target.ref, allowedOrigins);
        if (link.noMatch !== undefined) throw link.noMatch;
        if (link.leaves) throw new GuardRefusedError(`the link leads outside this environment, so it was not clicked${link.why ? ` (${link.why})` : ''}`);
      }
      forget();
      return inner.dispatch(event);
    },
    ...forwardOptional(inner),
    ...(hrefOf ? { hrefOf } : {}),
    // The escape hatches stay inside the environment. A command that names an address is checked first;
    // after one that could have moved the page, the page is checked and sent back if it left.
    ...(inner.raw
      ? {
          raw: async (argv: string[]) => {
            forget();
            const args = await guardRawArgs(inner, argv, allowedOrigins, baseUrl, refused);
            if (!isReadOnlyRaw(args)) await refuseBotCheck();
            const res = await inner.raw!(args);
            if (!isReadOnlyRaw(args)) {
              sweepNext = true;
              await enforceEnvironment(inner, allowedOrigins, baseUrl);
            }
            return res;
          },
        }
      : {}),
    ...(inner.evalScript
      ? {
          evalScript: async (js: string) => {
            forget();
            await refuseBotCheck();
            let res: Awaited<ReturnType<NonNullable<BrowserDriver['evalScript']>>> | undefined;
            let failure: unknown;
            try { res = await inner.evalScript!(js); } catch (err) { failure = err; }
            sweepNext = true;
            await enforceEnvironment(inner, allowedOrigins, baseUrl);
            if (failure !== undefined) throw failure;
            return res!;
          },
        }
      : {}),
  };
}

/** Verbs that only read: no navigation check after them. `vitals` is not one: it loads a page. */
const READ_ONLY_VERBS: ReadonlySet<string> = new Set(['get', 'is', 'console', 'errors', 'network', 'storage', 'cookies', 'snapshot', 'screenshot', 'set', 'highlight']);

/** True for a command that cannot move any page or open a tab: a read verb, or listing the tabs. */
function isReadOnlyRaw(args: readonly string[]): boolean {
  const verb = args[0] ?? '';
  return READ_ONLY_VERBS.has(verb) || (verb === 'tab' && (args[1] === undefined || args[1] === 'list'));
}

async function guardRawArgs(inner: BrowserDriver, argv: string[], allowedOrigins: readonly string[], baseUrl: string, refused: (what: string, url: string) => void): Promise<string[]> {
  const verb = argv[0] ?? '';
  // Every address the command loads, with or without a scheme, is resolved as the browser would and must be on the environment
  //. The command then runs with the full address, so the browser never has to guess.
  const out = [...argv];
  for (const i of rawAddressPositions(argv)) {
    const target = resolveRawAddress(argv[i]!, baseUrl);
    const shown = withoutQuery(argv[i]!).slice(0, 80);
    if (!isAllowedUrl(target, allowedOrigins)) throw new OutsideEnvironmentError('opening', target, shown);
    refused(`opening "${shown}"`, target);
    out[i] = target;
  }
  if ((verb === 'click' || verb === 'dblclick') && argv[1] !== undefined && !argv[1].startsWith('-')) {
    const link = await linkLeavesEnvironment(inner, argv[1], allowedOrigins);
    if (link.noMatch !== undefined) throw link.noMatch;
    if (link.leaves) throw new GuardRefusedError(`the link leads outside this environment, so it was not clicked${link.why ? ` (${link.why})` : ''}`);
  }
  return out;
}

/**
 * After a script or a raw command: no page of this session may be off the environment. Another tab that a script
 * or a command opened (`window.open`, `tab new`, `window new`, a link with a new target) is closed; the page the browser is on is
 * sent back to the base address. Either way the command is told it left. Needs the driver's `tabs`; without it only the page
 * the browser is on is checked.
 */
async function enforceEnvironment(inner: BrowserDriver, allowedOrigins: readonly string[], baseUrl: string): Promise<void> {
  const closed = await closeStrayTabs(inner, allowedOrigins);
  const sentBack = await returnIfOutside(inner, allowedOrigins, baseUrl);
  if (closed > 0) throw new RunnerSaid(`the command opened ${closed === 1 ? 'a page' : `${String(closed)} pages`} outside this environment, so ${closed === 1 ? 'it was' : 'they were'} closed${sentBack ? ' and the browser was sent back to the start page' : ''}`);
  if (sentBack) throw new RunnerSaid('the command left this environment, so the browser was sent back to the start page');
}

/** Closes every tab that is off the environment (never the last one) and returns how many. Without `tabs` it closes none. */
async function closeStrayTabs(inner: BrowserDriver, allowedOrigins: readonly string[]): Promise<number> {
  let closed = 0;
  if (!inner.tabs || !inner.closeTab) return 0;
  // A popup starts as a blank tab and loads a moment later, so a pass that still sees a blank tab looks once more.
  for (let pass = 0; pass < 2; pass++) {
    let tabs: Awaited<ReturnType<NonNullable<BrowserDriver['tabs']>>> = [];
    try {
      tabs = await inner.tabs();
    } catch {
      break; // the page check that follows still runs
    }
    let left = tabs.length;
    for (const t of tabs) {
      if (t.url === '' || t.url === 'about:blank' || isAllowedUrl(t.url, allowedOrigins)) continue;
      if (left <= 1) break; // the browser will not close its last tab: the page check sends that one back
      try {
        await inner.closeTab(t.id);
        closed++;
        left--;
      } catch {
        /* the page check that follows still runs */
      }
    }
    if (!tabs.some((t) => t.url === 'about:blank')) break;
    await new Promise((r) => setTimeout(r, 150));
  }
  return closed;
}

/** If the page the browser is on is outside the environment, go back to the base address. Returns whether it did. */
async function returnIfOutside(inner: BrowserDriver, allowedOrigins: readonly string[], baseUrl: string): Promise<boolean> {
  const { url } = await inner.snapshot();
  if (url === '' || url === 'about:blank' || isAllowedUrl(url, allowedOrigins)) return false;
  await inner.open(baseUrl).catch(() => undefined);
  return true;
}
