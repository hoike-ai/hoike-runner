// "Did you mean ...": the nearest valid name for a wrong one. Used for step fields, condition kinds and element names, so a failure
// says what to write instead of leaving the agent to look again. Pure.

/**
 * A name as it reads, not as the page spells its punctuation: an ellipsis character or three dots, curly or straight quotes, any dash, and any run of spaces
 * (a no-break space too) are the same (item 8a). Case, letters and words are not touched: names are still compared exactly otherwise.
 */
export const canonName = (s: string): string =>
  s.normalize('NFKC') // an ellipsis character becomes three dots, a no-break space a space, a full-width form its plain one
    .replace(/[\u2018\u2019\u201A\u201B\u2032]/g, "'")
    .replace(/[\u201C\u201D\u201E\u201F\u2033]/g, '"')
    .replace(/[\u2010-\u2015\u2212]/g, '-')
    .replace(/\s+/g, ' ')
    .trim();

/** Do two names read the same? (`canonName` on both.) */
export const sameName = (a: string | undefined, b: string | undefined): boolean => (a === undefined || b === undefined ? a === b : canonName(a) === canonName(b));

/** Lower case, letters and digits only: "Plan with Echo →" and "plan  with echo" are the same name. */
export const squash = (s: string): string => s.toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');

export function editDistance(a: string, b: string): number {
  const row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    let prev = row[0]!;
    row[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const tmp = row[j]!;
      row[j] = Math.min(row[j]! + 1, row[j - 1]! + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1));
      prev = tmp;
    }
  }
  return row[b.length]!;
}

/** The valid name closest to `name`: the same letters in another case or spelling, a plural, or a typo of a letter or two. */
export function nearestName(name: string, valid: readonly string[]): string | undefined {
  const n = squash(name);
  if (n === '') return undefined;
  const stem = (x: string): string => x.replace(/s$/, '');
  const same = valid.find((v) => squash(v) === n) ?? valid.find((v) => stem(squash(v)) === stem(n));
  if (same !== undefined) return same;
  let best: string | undefined;
  let bestD = Infinity;
  for (const v of valid) {
    const d = editDistance(n, squash(v));
    if (d < bestD) { best = v; bestD = d; }
  }
  return best !== undefined && bestD <= Math.max(1, Math.floor(Math.min(n.length, squash(best).length) / 3)) ? best : undefined;
}

/**
 * The names on a page that a missing target probably meant, best first, at most `max`: the same words with other case, spacing,
 * punctuation or an arrow; a name that contains it or is contained in it; or a typo.
 */
export function nearNames(name: string, names: readonly string[], max = 3): string[] {
  const n = squash(name);
  if (n === '') return [];
  const scored: Array<{ name: string; score: number }> = [];
  for (const x of new Set(names)) {
    if (x === name) continue;
    const q = squash(x);
    if (q === '') continue;
    if (q === n) scored.push({ name: x, score: 0 });
    else if (n.length >= 3 && q.length >= 3 && (q.includes(n) || n.includes(q))) scored.push({ name: x, score: 1 });
    else {
      const d = editDistance(n, q);
      if (d <= Math.max(1, Math.floor(Math.min(n.length, q.length) / 4))) scored.push({ name: x, score: 2 + d });
    }
  }
  return scored.sort((a, b) => a.score - b.score).slice(0, max).map((s) => s.name);
}

/**
 * The names on a page that read EXACTLY like `name` once case, spacing, punctuation and arrows are set aside (score 0 of `nearNames`). Only these cut a step's wait
 * short: a name that merely contains the target ("Save" in "Saved", "Send" in "Sending to the group") may be a different element, and the target may yet render
 */
export function squashEqualNames(name: string, names: readonly string[]): string[] {
  const n = squash(name);
  if (n === '') return [];
  return [...new Set(names)].filter((x) => x !== name && squash(x) === n);
}
