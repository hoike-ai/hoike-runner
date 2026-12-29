import type { BrowserDriver, ScreenshotImage } from '../core/driver.js';
import { RunnerSaid } from '../core/runner-said.js';
import { MIN_SECRET_LENGTH, secretForms } from '../contract/safety.js';
import { SECRET_AUTOCOMPLETE } from '../steps/secret-field.js';
import { WHOLE_TOKEN_BELOW } from './match.js';

// A picture never shows a value that a secret stands for, and nothing can be taken out of a picture once it is kept. So:
//   - the field a secret is typed in shows dots before the first key (`HIDE_FOCUSED_SCRIPT`), as a password field does. The picture of the step is still taken after it, and shows
//     the rest of the page as it is. (A picture from before the typing would show a page the step did not leave.)
//   - what the page itself does with the value (it repeats it as a heading, or draws the field anew) is looked for before each picture is taken and again after it, in what the
//     browser draws (`medium/browser/shown-text.ts`), and such a picture is not kept. After the next action only what went into a
//     secret field counts (`named-secrets.ts`).

const HIDDEN = '-webkit-text-security';

/** Run in the page: the field with the focus, in whatever same-origin frame or open shadow root it is, shows dots from now on. Answers what the field says it is; false: it could not be reached. */
export const HIDE_FOCUSED_SCRIPT = `(function () {
  var el = document.activeElement;
  for (var i = 0; el && i < 20; i++) {
    var inner = null;
    try { inner = el.shadowRoot ? el.shadowRoot.activeElement : el.contentDocument ? el.contentDocument.activeElement : null; } catch (e) { /* another site's frame */ }
    if (!inner) break;
    el = inner;
  }
  if (!el || !el.style || el === document.body || /^i?frame$/i.test(el.tagName)) return false;
  el.style.setProperty('${HIDDEN}', 'disc', 'important');
  return el.type === 'password' || ${String(SECRET_AUTOCOMPLETE)}.test(el.getAttribute('autocomplete') || '') ? 'secret' : 'plain';
})()`;

/** Case and width of a letter say nothing: a style can change both. */
const fold = (text: string): string => text.normalize('NFKC').toUpperCase().toLowerCase();
const LETTER_OR_DIGIT = /[\p{L}\p{N}]/u;
/** Soft hyphens, zero-width characters and the like: nobody sees them. */
const INVISIBLE = /\p{Default_Ignorable_Code_Point}/gu;
/** A dash of any length, and the minus sign. */
const DASH = /[\p{Pd}\u2212]/gu;
/** What a page may put between the parts of a value. */
const BETWEEN = /[\s\p{Pd}\u2212]+/u;
const seen = (text: string): string => fold(text.replace(INVISIBLE, ''));
const wordsOf = (text: string): string[] => seen(text).split(BETWEEN).filter((w) => w !== '');
/** Digits alone, with or without dashes: what a date is made of too. */
const ONLY_DIGITS = /^[\p{N}\p{Pd}\u2212]*\p{N}[\p{N}\p{Pd}\u2212]*$/u;
/** Stands between two pieces. */
const PIECE = '\u0001';

/**
 * Whether a short value of digits (a PIN) stands in the texts. Spaces in it say nothing, as for any value. Dashes do: 1229 is not in 2026-12-29, nor in 12 - 29. So they are ignored
 * only when a whole run of digits and dashes, which a space ends and a new piece does not, is the value.
 */
function showsDigits(texts: readonly string[], form: string): boolean {
  const pieces = texts.map((t) => seen(t).replace(DASH, '-'));
  const digits = [...seen(form).replace(DASH, '')];
  const gap = `[-${PIECE}]*`;
  const dashed = new RegExp(`(?<![\\p{L}\\p{N}])(?<!\\p{N}${PIECE}*-${gap})${digits.join(gap)}(?![\\p{L}\\p{N}])(?!${PIECE}*-${gap}\\p{N})`, 'u');
  const spaced = new RegExp(`(?<![\\p{L}\\p{N}])${[...seen(form).replace(DASH, '-')].join(`[\\s${PIECE}]*`)}(?![\\p{L}\\p{N}])`, 'u');
  const all = pieces.join(PIECE);
  return dashed.test(all) || spaced.test(all);
}

/**
 * Whether texts a page shows, in their order, hold one of these values in any way a page may write it (`secretForms`). The pieces are read as one text without its spaces, dashes
 * and invisible characters, and so is the value: one drawn one letter to a box, or as 482-913, is found too. A short one turns up inside ordinary words, so it counts only from the
 * start of a word or piece to the end of one, and one of digits by a rule of its own (`showsDigits`).
 */
export function textsShow(texts: readonly string[], values: readonly string[]): boolean {
  let all = '';
  const starts = new Set<number>();
  for (const text of texts) {
    for (const word of wordsOf(text)) {
      starts.add(all.length);
      all += word;
    }
  }
  const edge = (at: number, outside: string | undefined): boolean => outside === undefined || starts.has(at) || !LETTER_OR_DIGIT.test(outside);
  return values.filter((v) => v.length >= MIN_SECRET_LENGTH).some((value) => secretForms(value).some((form) => {
    if (value.length < WHOLE_TOKEN_BELOW && ONLY_DIGITS.test(form)) return showsDigits(texts, form);
    const want = wordsOf(form).join('');
    if (want === '') return false;
    const anywhere = value.length >= WHOLE_TOKEN_BELOW && want.length >= MIN_SECRET_LENGTH;
    for (let at = all.indexOf(want); at >= 0; at = all.indexOf(want, at + 1)) {
      if (anywhere || (edge(at, all[at - 1]) && edge(at + want.length, all[at + want.length]))) return true;
    }
    return false;
  }));
}

/** Why a picture of the page as it is now may not be kept: the page shows one of `values`, or what it shows can't be read. `what` says whose value it is. */
export async function whyNotKept(browser: BrowserDriver, values: readonly string[], what: string): Promise<string | undefined> {
  if (values.length === 0) return undefined;
  const texts = await browser.shownText?.().catch(() => undefined);
  if (texts === undefined) return `no picture was kept: Hoʻike could not tell whether the page shows ${what}`;
  return textsShow(texts, values) ? `no picture was kept: the page shows ${what}` : undefined;
}

/**
 * The two ways to a picture, each keeping one only when `why` has nothing against it, asked before it is taken and again after: a value shown for a moment can be gone by the second time.
 * A batch's other answers stay.
 */
export function keptPictures(from: BrowserDriver, why: () => Promise<string | undefined>): Pick<BrowserDriver, 'screenshot' | 'reviewBatch'> {
  return {
    ...(from.screenshot !== undefined ? {
      screenshot: async (): Promise<ScreenshotImage> => {
        const before = await why();
        if (before !== undefined) throw new RunnerSaid(before);
        const image = await from.screenshot!();
        const after = await why();
        if (after !== undefined) throw new RunnerSaid(after);
        return image;
      },
    } : {}),
    ...(from.reviewBatch !== undefined ? {
      reviewBatch: async (commands, opts) => {
        if (!commands.some((c) => c.kind === 'screenshot')) return from.reviewBatch!(commands, opts);
        const before = await why();
        const answers = await from.reviewBatch!(commands, opts);
        const against = before ?? await why();
        return against === undefined ? answers : answers.map((a, i) => (commands[i]?.kind === 'screenshot' ? { ok: false, error: against } : a));
      },
    } : {}),
  };
}
