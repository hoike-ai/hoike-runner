// One segment of a pattern, as the set of texts it takes, and how two such sets lie to each other. Every form the map accepts is a few fixed texts, or a fixed start, one or more
// characters, and a fixed end, so the question is decided exactly, from the fixed texts alone: nothing here is a guess from how a pattern looks, and the time it takes is that of
// comparing them, whoever wrote the map. Only a segment with several things scrubbed out of it needs a walk.

/** The texts a segment takes: these, or every one with the start, one or more characters (or digits), and the end. */
export type Texts = { words: ReadonlySet<string> } | Around;
interface Around { start: string; middle: 'any' | 'digit'; end: string }

/** How the addresses of one lie to those of another: `narrower` is inside the other, `crossing` shares some and has some of its own, as the other has. */
export type Relation = 'same' | 'narrower' | 'wider' | 'crossing' | 'disjoint';

/** Whether one text can begin with both, or end with both. */
export const startsAgree = (a: string, b: string): boolean => a.startsWith(b) || b.startsWith(a);
export const endsAgree = (a: string, b: string): boolean => a.endsWith(b) || b.endsWith(a);

const takesText = (t: Around, text: string): boolean =>
  text.length > t.start.length + t.end.length && text.startsWith(t.start) && text.endsWith(t.end) && (t.middle === 'any' || /^[0-9]+$/.test(text.slice(t.start.length, text.length - t.end.length)));

const flipped = (r: Relation): Relation => (r === 'narrower' ? 'wider' : r === 'wider' ? 'narrower' : r);
const oneShared = (a: Around, b: Around, text: string): Relation => (takesText(a, text) && takesText(b, text) ? 'crossing' : 'disjoint');

function wordsRelation(a: ReadonlySet<string>, b: ReadonlySet<string>): Relation {
  let shared = 0;
  for (const w of a) if (b.has(w)) shared++;
  if (shared === 0) return 'disjoint';
  return shared === a.size ? (shared === b.size ? 'same' : 'narrower') : shared === b.size ? 'wider' : 'crossing';
}

/** Two with the same middle, whose fixed texts agree: some text has the longer start and the longer end, so they share it. */
function sameMiddle(a: Pick<Around, 'start' | 'end'>, b: Pick<Around, 'start' | 'end'>): Relation {
  const aInside = a.start.startsWith(b.start) && a.end.endsWith(b.end);
  const bInside = b.start.startsWith(a.start) && b.end.endsWith(a.end);
  return aInside ? (bInside ? 'same' : 'narrower') : bInside ? 'wider' : 'crossing';
}

const NOT_DIGIT = /[^0-9]/;
const digitsFirst = (s: string): number => /^[0-9]*/.exec(s)![0].length;
/** Counted by hand: `[0-9]*$` would look again from every digit. */
const digitsLast = (s: string): number => { let n = 0; while (n < s.length && /[0-9]/.test(s[s.length - 1 - n]!)) n++; return n; };

/** Digits between fixed texts, beside any characters between fixed texts that agree with them. */
function digitsInAny(d: Around, any: Around): Relation {
  if (d.start.startsWith(any.start) && d.end.endsWith(any.end)) return 'narrower';
  // What the other's longer start, or longer end, asks of the digits.
  const first = any.start.slice(d.start.length);
  const last = any.end.length > d.end.length ? any.end.slice(0, any.end.length - d.end.length) : '';
  // Something that is no digit stands in it, and so in this one's own end (or start): that leaves one number of digits, and one text.
  if (NOT_DIGIT.test(first)) return oneShared(d, any, `${d.start}${first.slice(0, Math.max(0, digitsFirst(first) - digitsFirst(d.end)))}${d.end}`);
  if (NOT_DIGIT.test(last)) return oneShared(d, any, `${d.start}${last.slice(last.length - Math.max(0, digitsLast(last) - digitsLast(d.start)))}${d.end}`);
  return 'crossing';
}

/** Digits between fixed texts that agree, twice. The digits of the fixed texts count to the number in the middle, which then ends where the digits end. */
function digitsTwice(a: Around, b: Around): Relation {
  const read = (t: Around): { head: string; tail: string; start: string; end: string } => {
    const [s, e] = [t.start.length - digitsLast(t.start), digitsFirst(t.end)];
    return { head: t.start.slice(0, s), start: t.start.slice(s), end: t.end.slice(0, e), tail: t.end.slice(e) };
  };
  const [x, y] = [read(a), read(b)];
  if (x.head === y.head) return x.tail === y.tail ? sameMiddle(x, y) : 'disjoint';
  // The longer head holds the whole number of the other, so there is one text at most.
  const [short, long] = x.head.length < y.head.length ? [x, y] : [y, x];
  const rest = long.head.slice(short.head.length);
  return oneShared(a, b, `${short.head}${rest.slice(0, digitsFirst(rest))}${short.tail}`);
}

export function relationOf(a: Texts, b: Texts): Relation {
  if ('words' in a) {
    if ('words' in b) return wordsRelation(a.words, b.words);
    let inside = 0;
    for (const w of a.words) if (takesText(b, w)) inside++;
    return inside === 0 ? 'disjoint' : inside === a.words.size ? 'narrower' : 'crossing';
  }
  if ('words' in b) return flipped(relationOf(b, a));
  if (!startsAgree(a.start, b.start) || !endsAgree(a.end, b.end)) return 'disjoint';
  if (a.middle === 'digit') return b.middle === 'digit' ? digitsTwice(a, b) : digitsInAny(a, b);
  return b.middle === 'digit' ? flipped(digitsInAny(b, a)) : sameMiddle(a, b);
}

export type Fit = 'no' | 'sure' | 'perhaps';

/** Whether a pattern takes what a scrubbed segment was. `left`: what was not scrubbed, in order; something stood between each two. */
export function scrubbedFit(left: readonly string[], texts: Texts): Fit {
  const r = relationOf({ start: left[0]!, middle: 'any', end: left.at(-1)! }, texts);
  if (r === 'disjoint') return 'no';
  if (r === 'same' || r === 'narrower') return 'sure';
  // What stands between two scrubbed places leaves fewer texts, and that matters only to a pattern that takes no other characters there.
  if (left.length === 2 || ('middle' in texts && texts.middle === 'any')) return 'perhaps';
  return walk([left.flatMap((text, i) => [...(i > 0 ? [{ oneOrMore: 'any' } as const] : []), ...chars(text)])], languageOf(texts)) === 'disjoint' ? 'no' : 'perhaps';
}

// ---- The walk: through both at once, character by character. It takes any row of tokens, and is what the tests hold `relationOf` to. ----

type Token = { char: string } | { oneOrMore: 'any' | 'digit' };
type Language = readonly (readonly Token[])[];

const chars = (text: string): Token[] => [...text].map((char) => ({ char }));
export const languageOf = (t: Texts): Language => ('words' in t ? [...t.words].map(chars) : [[...chars(t.start), { oneOrMore: t.middle }, ...chars(t.end)]]);

const takes = (t: Token | undefined, c: string): boolean => t !== undefined && ('char' in t ? t.char === c : t.oneOrMore === 'any' || /[0-9]/.test(c));

/** Where a walk may stand in a language, as `alternative:tokens passed`. */
type Places = readonly (readonly [number, number])[];

function step(lang: Language, from: Places, c: string): Places {
  const to = new Map<string, readonly [number, number]>();
  const reach = (alt: number, n: number): void => { to.set(`${String(alt)}:${String(n)}`, [alt, n]); };
  for (const [alt, n] of from) {
    const tokens = lang[alt]!;
    if (takes(tokens[n], c)) reach(alt, n + 1);
    const last = tokens[n - 1];
    if (last !== undefined && 'oneOrMore' in last && takes(last, c)) reach(alt, n);
  }
  return [...to.values()];
}

const keyOf = (p: Places): string => p.map(([a, n]) => `${String(a)}:${String(n)}`).sort().join();
const isWhole = (lang: Language, p: Places): boolean => p.some(([alt, n]) => n === lang[alt]!.length);

export function walk(a: Language, b: Language): Relation {
  // Every character either names, and one digit and one other that neither does: any further one would be told apart by nothing.
  const named = new Set([...a, ...b].flat().flatMap((t) => ('char' in t ? [t.char] : [])));
  const alphabet = [...named, ...[...'0123456789'].filter((d) => !named.has(d)).slice(0, 1), '\u0000'];
  const start = (lang: Language): Places => lang.map((_, i) => [i, 0] as const);
  const queue: Array<[Places, Places]> = [[start(a), start(b)]];
  const seen = new Set<string>();
  let [both, onlyA, onlyB] = [false, false, false];
  while (queue.length > 0 && !(both && onlyA && onlyB)) {
    const [pa, pb] = queue.pop()!;
    // One of them has no text that goes on like this. The other has, from any place it stands in, and nothing more can be learned here.
    if (pa.length === 0 || pb.length === 0) {
      onlyA ||= pa.length > 0;
      onlyB ||= pb.length > 0;
      continue;
    }
    const key = `${keyOf(pa)}|${keyOf(pb)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const [inA, inB] = [isWhole(a, pa), isWhole(b, pb)];
    both ||= inA && inB;
    onlyA ||= inA && !inB;
    onlyB ||= inB && !inA;
    for (const c of alphabet) queue.push([step(a, pa, c), step(b, pb, c)]);
  }
  if (!both) return 'disjoint';
  if (onlyA) return onlyB ? 'crossing' : 'wider';
  return onlyB ? 'narrower' : 'same';
}

/** The relation of two sets that are each made of independent parts, from the relations of the parts. */
export function together(parts: readonly Relation[]): Relation {
  if (parts.includes('disjoint')) return 'disjoint';
  const said = new Set(parts.filter((r) => r !== 'same'));
  if (said.size === 0) return 'same';
  return said.size === 1 ? [...said][0]! : 'crossing';
}
