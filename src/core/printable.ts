// Much of what the runner prints was written by somebody else: names and answers from Hoʻike, words off a page. Every write to a terminal or a log goes through here.

/** Characters that change which way a line reads. */
const TURNS = /[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;

/**
 * What goes to the log, so that nothing in it reads in another order, or gives the CI system an order: a line that starts with `::` (GitHub), or `##[`, `##vso[` and `##teamcity[`
 * anywhere in one (GitHub, Azure, TeamCity). A zero-width space splits the sign and the words stay readable. Our own line breaks stay.
 */
export const harmless = (text: string): string => text
  .replace(TURNS, '')
  .replace(/\r\n?|[\u0085\u2028\u2029]/g, '\n').replace(/[^\P{Cc}\n]/gu, ' ')
  .replace(/^(\s*):(?=:)/gm, '$1:\u200b').replace(/#(?=#[a-z]*\[)/gi, '#\u200b');

const escaped = (c: string): string => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`;

/** The same for a line of JSON, which a program reads: what `harmless` would change is written as an escape, so the values stay as they were. */
export const printableJson = (json: string): string => json.replace(TURNS, escaped).replace(/[\u007f-\u009f\u2028\u2029]/g, escaped).replace(/#(?=#[a-z]*\[)/gi, escaped);
