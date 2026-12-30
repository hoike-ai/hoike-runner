import type { AccountProduct } from '../contract/index.js';
import { waitForLock } from '../update/lock.js';
import { plain } from './device.js';
import { placeNamed, productOf, writeProduct, type ProductRecord } from './files.js';

// The account is right about a product's name and address, and this computer's record of them is a copy. Setup brings the copy in line each time it runs, and the runner while it
// runs; both say what changed, in the same words.

/** An address as a person reads it: with no lone slash at its end. */
export const shownAddress = (address: string): string => {
  const u = new URL(address);
  return u.pathname === '/' && u.search === '' && u.hash === '' ? u.origin : u.href;
};

/** The record as the account has the product now. What only this computer knows (the folder, whether it is served) stays. */
export function inLine(record: ProductRecord, product: AccountProduct): ProductRecord {
  const { app: _was, ...kept } = record;
  return { ...kept, productId: product.id, productName: plain(product.name), ...(product.app !== undefined ? { app: new URL(product.app).href } : {}) };
}

/** What a person is told of a change to the record: a line for the name and one for the address, or nothing. */
export function whatChanged(before: ProductRecord, now: ProductRecord): string[] {
  const lines: string[] = [];
  if (before.productName !== now.productName) lines.push(`The product is now called ${now.productName} (was ${before.productName}).`);
  const [was, is] = [before.app, now.app].map((a) => (a !== undefined ? new URL(a) : undefined));
  if (was?.href === is?.href) return lines;
  if (is === undefined) lines.push(`The address is no longer ${shownAddress(was!.href)}: Hoʻike opens the product itself now, and nothing on this computer has to.`);
  else if (was === undefined) lines.push(`The address is now ${shownAddress(is.href)}, which this computer’s runner opens (Hoʻike opened the product itself before).`);
  else {
    // The same computer on another port is said by the port alone.
    const onlyPort = was.protocol === is.protocol && was.hostname === is.hostname && was.pathname === is.pathname && was.search === is.search && was.port !== '';
    lines.push(`The address is now ${shownAddress(is.href)} (was ${onlyPort ? `:${was.port}` : shownAddress(was.href)}).`);
  }
  return lines;
}

/** How long the running runner waits for another change of the config. Then it leaves it: it asks the account again soon. */
const LOCK_MS = 5_000;

/** The running runner's: writes what the account says into its config, and gives the lines to say. Nothing changed, or the config is being changed by a command: none. */
export async function takeAccount(dir: string, placeName: string, product: AccountProduct, sleep: (ms: number) => Promise<void>): Promise<string[]> {
  const place = placeNamed(dir, placeName);
  const differs = (): { now: ProductRecord; lines: string[] } | undefined => {
    const before = productOf(place);
    if (before === undefined) return undefined;
    const now = inLine(before, product);
    const lines = whatChanged(before, now);
    return lines.length > 0 ? { now, lines } : undefined;
  };
  if (differs() === undefined) return [];
  const lock = await waitForLock(dir, LOCK_MS, sleep);
  if (!lock.ok) return [];
  try {
    // Read again with the lock held: a command may have changed it meanwhile.
    const change = differs();
    if (change === undefined) return [];
    writeProduct(place, change.now);
    return change.lines;
  } finally {
    lock.release();
  }
}
