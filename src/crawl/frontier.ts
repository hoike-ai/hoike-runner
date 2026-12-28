import { abstractRoute } from '../abstraction/route-pattern.js';
import { entriesAt, place, type MapEntry, type ProductMap } from '../map/index.js';

// What a crawl has yet to open, and in which order. The order depends only on what was added, so that the same site is crawled the same way twice.

/** A fragment that is a route of the app (`#/books`, `#!/books`), not a place on a page. */
const routeInFragment = (hash: string): string => (/^#!?\//.test(hash) ? hash : '');

/** One address however it is spelled (RFC 3986, section 6): what a crawl has seen is kept by this. The browser is given the address as the link has it. */
export function addressKey(address: string): string {
  let u: URL;
  try {
    u = new URL(address);
  } catch {
    return address;
  }
  for (const name of [...u.searchParams.keys()]) if (/^utm_/i.test(name)) u.searchParams.delete(name);
  u.searchParams.sort();
  const query = u.searchParams.toString();
  return `${u.origin}${u.pathname.replace(/\/$/, '')}${query !== '' ? `?${query}` : ''}${routeInFragment(u.hash).replace(/(?<!#!?)\/$/, '')}`;
}

/** What an address looks like once its ids are taken out, with the route an app keeps in its fragment. It only says how pages are shared out: which screen a page shows is the map's to say. */
function shapeOf(address: string): string {
  const origin = /^[a-z][a-z0-9+.-]*:\/\/[^/?#]*/i.exec(address)?.[0].toLowerCase() ?? '';
  const route = routeInFragment(/#.*$/s.exec(address)?.[0] ?? '').replace(/^#!?/, '');
  return `${origin}${abstractRoute(address)}${route !== '' ? `#${abstractRoute(route)}` : ''}`;
}

/** Which addresses share a budget: those of one entry of the product's map, and, for one that fits none or when there is no map, those of one shape. */
export function budgetsOf(map?: ProductMap, baseUrls: Readonly<Record<string, string>> = {}): (address: string) => string {
  const numbers = new Map<MapEntry, number>((map?.entries ?? []).map((e, i) => [e, i]));
  return (address) => {
    const at = map !== undefined ? place(entriesAt(map.entries, baseUrls, address), address) : undefined;
    return at?.placed === true ? `entry ${String(numbers.get(at.entry))}` : `shape ${shapeOf(address)}`;
  };
}

/** The most addresses of one budget that are opened while there is something else to open: more lessons say little that two did not. */
const PER_BUDGET = 2;

export interface Waiting { address: string; depth: number }

/** The addresses, first come first served, but for those of a budget that is spent: they wait for all the others. `Click` is what stands for a link that has no address. */
export class Frontier<Click> {
  private readonly seen = new Set<string>();
  private readonly spent = new Map<string, number>();
  private addresses: Array<Waiting & { key: string; budget: string }> = [];
  private readonly clicks: Click[] = [];

  constructor(private readonly budgetOf: (address: string) => string) {}

  /** Whether anything is left to open or to click. */
  get waits(): boolean {
    return this.addresses.length > 0 || this.clicks.length > 0;
  }

  /** Takes an address in, once. */
  add(address: string, depth: number): void {
    const key = addressKey(address);
    if (this.seen.has(key)) return;
    this.seen.add(key);
    this.addresses.push({ key, budget: this.budgetOf(address), address, depth });
  }

  addClick(click: Click): void {
    this.clicks.push(click);
  }

  /** A start address, which is opened whatever its budget. */
  start(address: string): void {
    this.drop(address);
    this.count(this.budgetOf(address));
  }

  /** The browser is at this address, sent there from `asked` when that is another: it is not opened again, and counts for its budget. */
  reached(address: string, asked: string): void {
    this.drop(address);
    const budget = this.budgetOf(address);
    if (this.budgetOf(asked) !== budget) this.count(budget);
  }

  private count(budget: string): void {
    this.spent.set(budget, (this.spent.get(budget) ?? 0) + 1);
  }

  /** It is never opened, now or later. */
  drop(address: string): void {
    const key = addressKey(address);
    this.seen.add(key);
    this.addresses = this.addresses.filter((a) => a.key !== key);
  }

  /** The next thing to do. An address it names is opened by the caller, and counts for its budget whatever comes of it. */
  next(): { open: Waiting } | { click: Click } | undefined {
    const i = this.addresses.findIndex((a) => (this.spent.get(a.budget) ?? 0) < PER_BUDGET);
    if (i < 0) {
      const click = this.clicks.shift();
      if (click !== undefined) return { click };
    }
    const [open] = this.addresses.splice(Math.max(i, 0), 1);
    if (open === undefined) return undefined;
    this.count(open.budget);
    return { open };
  }
}
