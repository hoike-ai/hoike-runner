import type { A11ySnapshot, BrowserDriver, Landmark } from '../core/driver.js';
import { identify, type IdentifiedElement } from '../screens/identity.js';
import { linkLeavesEnvironment } from '../screens/link-guard.js';

/** The link an edge clicked: its identity parts (region/ordinal only when the page gave them). */
export interface CrawlVia {
  role: string;
  name?: string;
  region?: Landmark[];
  ordinal?: number;
}

export interface CrawlEdge {
  from: string;
  to: string;
  via: CrawlVia;
}

export interface TransitionGraph {
  nodes: string[];
  edges: CrawlEdge[];
}

export interface CrawlOptions {
  startUrl: string;
  maxStates?: number;
  maxDepth?: number;
  /**
   * Called for the start state and for every newly discovered state, while the driver is
   * still on that page, with the discovery order (0 = start). The screens library hooks in here.
   * An observer error never aborts the crawl.
   */
  /**
   * Live crawls: a link is clicked only if its address is on one of these origins. The address is read
   * before the click, so a page outside the environment (e.g. a footer link to production) is never loaded.
   */
  allowedOrigins?: readonly string[];
  /** Stop as soon as `maxStates` is reached, rather than go on clicking links only to record more edges. */
  stopWhenFull?: boolean;
  /** A time (ms since the epoch) after which no further link is tried. */
  deadline?: number;
  /** Stop before the next link is tried. */
  signal?: AbortSignal;
  observer?: (snapshot: A11ySnapshot, order: number) => Promise<void> | void;
}

interface Frontier {
  sig: string;
  url: string;
  depth: number;
}

const DEFAULT_MAX_STATES = 50;
const DEFAULT_MAX_DEPTH = 5;

/**
 * Return true when `url` is same-origin as `origin`. Returns false for
 * malformed urls so the caller can safely treat them as off-origin.
 */
function isSameOrigin(url: string, origin: string): boolean {
  try {
    return new URL(url).origin === origin;
  } catch {
    return false;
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
 * Read-only BFS crawler. Follows ONLY navigation links (role 'link'); never
 * types, fills, selects, or submits, so it cannot mutate app state. States are
 * URL-addressable: a state is revisited by re-opening its recorded url. Bounded
 * by maxStates + maxDepth. Stays within the same origin as startUrl: edges to
 * off-origin targets are recorded but those targets are NOT enqueued or added to
 * graph.nodes. Returns the discovered transition graph.
 */
export async function crawl(driver: BrowserDriver, opts: CrawlOptions): Promise<TransitionGraph> {
  const maxStates = opts.maxStates ?? DEFAULT_MAX_STATES;
  const maxDepth = opts.maxDepth ?? DEFAULT_MAX_DEPTH;
  // null when startUrl is relative (no parseable origin); treated as "no origin
  // constraint" for backward compatibility with unit tests that use relative urls.
  let startOrigin: string | null;
  try {
    startOrigin = new URL(opts.startUrl).origin;
  } catch {
    startOrigin = null;
  }

  await driver.open(opts.startUrl);
  const start = await driver.snapshot();

  const observe = async (snap: A11ySnapshot, order: number): Promise<void> => {
    if (!opts.observer) return;
    try {
      await opts.observer(snap, order);
    } catch {
      /* evidence only */
    }
  };
  await observe(start, 0);

  const visited = new Set<string>([start.sig]);
  const nodes: string[] = [start.sig];
  const edges: CrawlEdge[] = [];
  const queue: Frontier[] = [{ sig: start.sig, url: start.url, depth: 0 }];

  const done = (): boolean => (opts.stopWhenFull === true && nodes.length >= maxStates) || (opts.deadline !== undefined && Date.now() >= opts.deadline) || opts.signal?.aborted === true;

  while (queue.length > 0 && !done()) {
    const state = queue.shift() as Frontier;
    if (state.depth >= maxDepth) continue;

    // Return to the state and read its navigation links (by name; refs are
    // regenerated on every snapshot so we resolve them fresh before each click).
    await driver.open(state.url);
    const snap = await driver.snapshot();
    if (snap.sig !== state.sig) continue; // not reproducible by url; skip expansion
    // Every link by IDENTITY (role + name + region + ordinal), not by name: two links named alike in
    // different places are two edges, and each click goes to its own element.
    const links = identify(snap.elements).filter((e) => e.role === 'link' && e.name !== undefined);

    for (const link of links) {
      if (done()) break;
      await driver.open(state.url);
      const fresh = await driver.snapshot();
      if (fresh.sig !== state.sig) break; // state drifted; abandon this expansion
      const target = identify(fresh.elements).find((e) => sameIdentity(e, link));
      if (!target) continue;
      if ((await linkLeavesEnvironment(driver, target.ref, opts.allowedOrigins)).leaves) continue;
      await driver.dispatch({ kind: 'click', target: { ref: target.ref } });
      const after = await driver.snapshot();
      edges.push({ from: state.sig, to: after.sig, via: viaOf(link) });
      if (!visited.has(after.sig) && nodes.length < maxStates && (startOrigin === null || isSameOrigin(after.url, startOrigin))) {
        visited.add(after.sig);
        nodes.push(after.sig);
        await observe(after, nodes.length - 1);
        queue.push({ sig: after.sig, url: after.url, depth: state.depth + 1 });
      }
    }
  }

  return { nodes, edges };
}
