import { sameName } from '../control/near.js';
import type { A11ySnapshot, BrowserDriver, LayoutProbeTarget } from '../core/driver.js';
import { forwardOptional } from '../medium/browser/forward.js';

// Some sign-in pages ask for the email address first and already hold a password field that nobody can see or click, for password managers. A page read lists it like any other. A
// recipe that waits for "Password" and types into it then typed there, while the page was still on its way to the one that asks: the field people see stayed empty, and the sign-in
// stopped at it. So while a recipe runs, such a field is not on the page.

/** Leaves the fields named one of `names` (those a recipe types a secret into) out of each page read while nobody can see or click them. */
export function withoutUnseenFields(inner: BrowserDriver, names: readonly string[]): BrowserDriver {
  /** The last read left one out. */
  let left = false;
  const read = async (o?: Parameters<BrowserDriver['snapshot']>[0]): Promise<{ page: A11ySnapshot; unseen: Set<string> }> => {
    const page = await inner.snapshot(o);
    const count = new Map<string, number>();
    const fields: Array<{ ref: string; target: LayoutProbeTarget }> = [];
    for (const e of page.elements) {
      const { role, name } = e;
      // The layout probe doesn't look into frames, so a field in one is not counted, and stays.
      if (role !== 'textbox' || name === undefined || !names.some((n) => sameName(name, n)) || e.region?.some((r) => r.role === 'iframe') === true) continue;
      const key = name.trim().toLowerCase();
      const ordinal = count.get(key) ?? 0;
      count.set(key, ordinal + 1);
      fields.push({ ref: e.ref, target: { role, name, ordinal } });
    }
    if (fields.length === 0 || inner.layoutFacts === undefined) return { page, unseen: new Set() };
    // A page that can't be asked is read as it is.
    const facts = await inner.layoutFacts(fields.map((f) => f.target)).catch(() => []);
    // A read lists fields of shadow roots too, and doesn't say so. Where it lists another number than the probe sees, a place says nothing of which field is which: none is left out.
    return { page, unseen: new Set(fields.filter(({ target }, i) => facts[i]?.unseen === true && facts[i].among === count.get(target.name!.trim().toLowerCase())).map((f) => f.ref)) };
  };
  return {
    open: (url) => inner.open(url), applyAuth: (s) => inner.applyAuth(s), close: () => inner.close(), dispatch: (e) => inner.dispatch(e), ...forwardOptional(inner),
    snapshot: async (o) => {
      let { page, unseen } = await read(o);
      // The page may have changed between the read and the question, and the field that is seen now be another one: it is read again.
      if (left && unseen.size === 0) ({ page, unseen } = await read());
      left = unseen.size > 0;
      return left ? { ...page, elements: page.elements.filter((e) => !unseen.has(e.ref)) } : page;
    },
  };
}
