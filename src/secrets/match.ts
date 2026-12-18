// Where a saved value counts as being in a text. A long value is found anywhere. A short one (a PIN) turns up inside ordinary numbers and words, so it is found only when
// it stands alone: the whole text, or a token with no letter or digit against it.

/** Values shorter than this are matched as whole tokens only. */
export const WHOLE_TOKEN_BELOW = 8;

const escaped = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const LETTER_OR_DIGIT = '[\\p{L}\\p{N}]';

/** The places of `form` (one way of writing `value`) that count, as a pattern, or undefined for any place. A `%xx` before it, as in an address, is not part of its token. */
function alone(form: string, value: string): RegExp | undefined {
  if (value.length >= WHOLE_TOKEN_BELOW) return undefined;
  const before = /^[\p{L}\p{N}]/u.test(form) ? `(?:(?<!${LETTER_OR_DIGIT})|(?<=%[0-9A-Fa-f]{2}))` : '';
  const after = /[\p{L}\p{N}]$/u.test(form) ? `(?!${LETTER_OR_DIGIT})` : '';
  return new RegExp(`${before}${escaped(form)}${after}`, 'gu');
}

export function holdsForm(text: string, form: string, value: string): boolean {
  if (!text.includes(form)) return false;
  const pattern = alone(form, value);
  return pattern === undefined || text.search(pattern) >= 0;
}

export function takeOutForm(text: string, form: string, value: string, mark: string): string {
  if (!text.includes(form)) return text;
  const pattern = alone(form, value);
  return pattern === undefined ? text.split(form).join(mark) : text.replace(pattern, () => mark);
}
