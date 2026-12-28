import type { A11ySnapshot, SnapshotElement } from '../core/driver.js';

// Note: digit-run erasure (value-equivalence) can over-collapse genuine numbered
// states (e.g. wizard "Step 1" vs "Step 2"); per spec §5 such distinctions should
// be expressed as adapter data facets.
export function normalizeLabel(name: string): string {
  return name.trim().toLowerCase().replace(/\s+/g, ' ').replace(/\d+/g, '#');
}

/** The most elements one row of a list or table is read as having. */
const MAX_ROW = 12;
/** What a row says, not what can be done with it: its name is data, and differs from row to row. */
const ROW_TEXT: ReadonlySet<string> = new Set(['link', 'cell', 'gridcell', 'rowheader', 'row', 'listitem', 'article', 'heading', 'option', 'treeitem']);
/** In these a link's name is the app's own, not data: one more link in a menu is a change. */
const MENUS: ReadonlySet<string> = new Set(['navigation', 'banner', 'contentinfo']);
const ANY = '*';

interface Token {
  role: string;
  name: string;
  /** Its role and its landmarks: what the same place of the next row has too. */
  place: string;
  isText: boolean;
}

function tokenOf(el: SnapshotElement): Token {
  const region = el.region ?? [];
  return {
    role: el.role, name: normalizeLabel(el.name ?? ''), place: JSON.stringify([el.role, region.map((l) => [l.role, l.name ?? ''])]),
    isText: ROW_TEXT.has(el.role) && !region.some((l) => MENUS.has(l.role)),
  };
}

/** The `size` elements from `at` on as one row: its text erased, and out of its controls' names too ("Edit Anna" is "edit *"). */
function rowAt(tokens: readonly Token[], at: number, size: number): string {
  const row = tokens.slice(at, at + size);
  const said = row.filter((t) => t.isText && t.name.length > 1).map((t) => t.name);
  return row.map((t) => `${t.role}:${t.isText ? ANY : said.reduce((name, text) => name.replace(text, ANY), t.name)}`).join(',');
}

/** The rows that start at `at`, when what is there repeats: the row, and how many elements they all have. The reading that takes in the most wins, then the shortest row. */
function rowsAt(tokens: readonly Token[], at: number): { row: string; length: number } | undefined {
  let best: { row: string; length: number } | undefined;
  for (let size = 1; size <= MAX_ROW && at + 2 * size <= tokens.length; size++) {
    const row = rowAt(tokens, at, size);
    let end = at + size;
    while (end + size <= tokens.length && tokens.slice(end, end + size).every((t, i) => t.place === tokens[at + i]!.place) && rowAt(tokens, end, size) === row) end += size;
    const count = (end - at) / size;
    if (count < 2) continue;
    const first = tokens.slice(at, at + size);
    const sameNames = tokens.slice(at, end).every((t, i) => t.name === first[i % size]!.name);
    // With no control to tell a row by, two texts beside each other are no list yet, and headings alone are a page's parts.
    if (!sameNames && first.every((t) => t.isText) && (count < 3 || first.every((t) => t.role === 'heading'))) continue;
    if (best === undefined || end - at > best.length) best = { row, length: end - at };
  }
  return best;
}

/**
 * Returns a canonical string representing the structural identity of a UI
 * surface at the value-erased altitude. Rows that repeat (a list, a table, cards)
 * count once, whatever they say and however many there are. A snapshot has no
 * parents, so rows are read from the order of the elements: the same roles in the
 * same landmark again, with the same controls. Tokens are SORTED before joining,
 * so that where on the page the rest is does not matter.
 */
export function structuralSignature(snapshot: A11ySnapshot): string {
  const tokens = snapshot.elements.map(tokenOf);
  const single: string[] = [];
  const rows = new Set<string>();
  for (let i = 0; i < tokens.length;) {
    const found = rowsAt(tokens, i);
    if (found !== undefined) {
      rows.add(`[${found.row}]`);
      i += found.length;
    } else {
      single.push(`${tokens[i]!.role}:${tokens[i]!.name}`);
      i++;
    }
  }
  return [...single, ...rows].sort().join('|');
}
