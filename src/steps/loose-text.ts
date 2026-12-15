import { plain } from './util.js';

// `textLoose` (live-authoring "Conditions"): deterministic matching of generated text, built for Echo output.
// NFKC, lower case, typographic quotes and dashes folded to ASCII, whitespace collapsed, punctuation trimmed at word
// edges. No model, no fuzziness: a phrase matches when its words appear in order and next to each other.

const QUOTES_SINGLE = /[‘’‚‛′]/g;
const QUOTES_DOUBLE = /[“”„‟″]/g;
const DASHES = /[‐-―−]/g;
const EDGE_PUNCTUATION = /^\p{P}+|\p{P}+$/gu;

/** The words of a text after normalization. */
export function looseWords(text: string): string[] {
  return text
    .normalize('NFKC')
    .toLowerCase()
    .replace(QUOTES_SINGLE, "'")
    .replace(QUOTES_DOUBLE, '"')
    .replace(DASHES, '-')
    .split(/\s+/)
    .map((w) => w.replace(EDGE_PUNCTUATION, ''))
    .filter((w) => w !== '');
}

/** The normalized text: its words joined by single spaces. */
export function normalizeLoose(text: string): string {
  return looseWords(text).join(' ');
}

/** Does `phrase` (normalized the same way) appear in `normalized` as whole, adjacent words? An empty phrase never matches. */
export function containsPhrase(normalized: string, phrase: string): boolean {
  const p = normalizeLoose(phrase);
  if (p === '') return false;
  return ` ${normalized} `.includes(` ${p} `);
}

export interface LooseSpec {
  allOf?: string[] | undefined;
  anyOf?: string[] | undefined;
  noneOf?: string[] | undefined;
  minWords?: number | undefined;
}

export interface LooseResult {
  holds: boolean;
  /** The spec in words. */
  expected: string;
  /** What was found, in words (missing phrases, forbidden phrases found, the word count). */
  actual: string;
  /** Item 8b: with `anyOf`, the first phrase (in the order given) that was found, 1-based, and of how many. */
  branch?: { index: number; of: number; label: string };
}

const quoted = (items: readonly string[]): string => items.map((i) => `"${i}"`).join(', ');

/** Evaluate a loose-text spec over the lines of text in scope. */
export function evaluateLoose(spec: LooseSpec, lines: readonly string[]): LooseResult {
  const words = lines.flatMap((l) => looseWords(l));
  const normalized = words.join(' ');
  const parts: string[] = [];
  const found: string[] = [];
  let holds = true;

  if (spec.allOf && spec.allOf.length > 0) {
    parts.push(`all of ${quoted(spec.allOf)}`);
    const missing = spec.allOf.filter((p) => !containsPhrase(normalized, p));
    if (missing.length > 0) {
      holds = false;
      found.push(`missing ${quoted(missing)}`);
    }
  }
  if (spec.anyOf && spec.anyOf.length > 0) {
    parts.push(`any of ${quoted(spec.anyOf)}`);
    if (!spec.anyOf.some((p) => containsPhrase(normalized, p))) {
      holds = false;
      found.push('none of the any-of phrases');
    }
  }
  if (spec.noneOf && spec.noneOf.length > 0) {
    parts.push(`none of ${quoted(spec.noneOf)}`);
    const present = spec.noneOf.filter((p) => containsPhrase(normalized, p));
    if (present.length > 0) {
      holds = false;
      found.push(`found ${quoted(present)}`);
    }
  }
  if (spec.minWords !== undefined) {
    parts.push(`at least ${String(spec.minWords)} words`);
    if (words.length < spec.minWords) holds = false;
  }
  found.push(`${String(words.length)} ${words.length === 1 ? 'word' : 'words'}`);
  const any = spec.anyOf ?? [];
  const at = any.findIndex((p) => containsPhrase(normalized, p));
  return { holds, expected: plain(parts.join('; ')), actual: plain(found.join('; ')), ...(any.length > 0 && at >= 0 ? { branch: { index: at + 1, of: any.length, label: `"${any[at]!}"` } } : {}) };
}
