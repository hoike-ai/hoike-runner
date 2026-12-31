import type { BrowserDriver, FieldKind } from '../core/driver.js';
import { PASSWORD_AUTOCOMPLETE } from '../medium/browser/focused-field.js';
import { selectorTarget } from '../medium/browser/target-ref.js';
import type { SelectorKind } from '../control/types.js';

// The one place that decides whether a field holds a secret. `guard:sensitive-field` is never
// overridable, so it must hold on EVERY way text reaches a field: a typed fill or type by name, by ref or by selector, a raw
// `fill`, `type`, `find ... fill`, `keyboard type`, `keyboard inserttext` and a single-key `press`. The field is read from the
// page itself (its `type` and `autocomplete`), not guessed from the words of the step, because a CSS selector such as `#pw`
// says nothing about what the element is.

export const SECRET_AUTOCOMPLETE = /\b(?:current-password|new-password|one-time-code)\b/i;

/** The selector that names the field with keyboard focus. */
export const FOCUSED = ':focus';

/** The `type` and `autocomplete` of the field at `target` (an `@ref`, a selector in the form a step carries, or none for the focused field), each undefined when it has none or can't be read. */
async function readField(driver: BrowserDriver, target: string | undefined): Promise<{ type?: string | undefined; autocomplete?: string | undefined }> {
  const inspect = driver.inspect?.bind(driver);
  if (!inspect) return {};
  const at = target ?? FOCUSED;
  const read = async (name: string): Promise<string | undefined> => {
    try {
      const v = (await inspect({ what: 'attr', target: at, name })).value;
      return typeof v === 'string' ? v : undefined;
    } catch {
      return undefined; // no such element, or the browser could not read it: the action itself will say so
    }
  };
  // Both reads at once: each is a browser process of about 220 ms, and they do not depend on each other.
  const [type, autocomplete] = await Promise.all([read('type'), read('autocomplete')]);
  return { type, autocomplete };
}

/** What the field at `target` says it is, asked of the browser: it answers for a field in a closed shadow root too. Undefined: it can't be told. */
export async function fieldKind(driver: BrowserDriver, target: string | undefined): Promise<FieldKind | undefined> {
  const { type, autocomplete } = await readField(driver, target);
  if (type?.trim().toLowerCase() === 'password' || PASSWORD_AUTOCOMPLETE.test(autocomplete ?? '')) return 'password';
  if (SECRET_AUTOCOMPLETE.test(autocomplete ?? '')) return 'secret';
  return type === undefined && autocomplete === undefined ? undefined : 'plain';
}

/** Why the field at `target` holds a secret, or undefined when it does not or cannot be told. Reads only: `get attr`. */
export async function secretFieldReason(driver: BrowserDriver, target: string | undefined): Promise<string | undefined> {
  const { type, autocomplete } = await readField(driver, target);
  if (type !== undefined && type.trim().toLowerCase() === 'password') return 'a password field';
  if (autocomplete !== undefined && SECRET_AUTOCOMPLETE.test(autocomplete)) return `a field whose autocomplete is ${autocomplete.trim().slice(0, 30)}`;
  return undefined;
}

/** What a typing command needs checked: the field it names, the focused field, or (when the field cannot be named first) the focused field afterwards. */
export type TypingCheck =
  | { when: 'before'; target: string | undefined }
  | { when: 'after' };

const FIND_LOCATORS: ReadonlySet<string> = new Set(['role', 'text', 'label', 'placeholder', 'alt', 'title', 'testid']);
const WRITING_ACTIONS: ReadonlySet<string> = new Set(['fill', 'type']);
const isPrintableKey = (k: string | undefined): boolean => k !== undefined && [...k].length === 1;

/** The flag's value in `args`, or undefined. */
function flagValue(args: readonly string[], flag: string): string | undefined {
  const i = args.indexOf(flag);
  return i >= 0 ? args[i + 1] : undefined;
}

/**
 * Does this raw command put text into a field, and which field? undefined for a command that does not type. Covers `fill`,
 * `type`, `find <locator> <value> fill|type`, `keyboard type|inserttext` and a single-character `press`.
 */
export function rawTypingCheck(argv: readonly string[]): TypingCheck | undefined {
  const verb = argv[0];
  const rest = argv.slice(1);
  if (verb === 'fill' || verb === 'type') {
    const target = rest.find((a) => !a.startsWith('-'));
    return { when: 'before', target };
  }
  if (verb === 'keyboard') return rest[0] === 'type' || rest[0] === 'inserttext' ? { when: 'before', target: undefined } : undefined;
  if (verb === 'press') return isPrintableKey(rest.find((a) => !a.startsWith('-'))) ? { when: 'before', target: undefined } : undefined;
  if (verb === 'find') {
    const locator = rest[0];
    if (locator === undefined) return undefined;
    const actionAt = locator === 'nth' ? 3 : 2;
    const action = rest[actionAt];
    if (action === undefined || !WRITING_ACTIONS.has(action)) return undefined;
    if (FIND_LOCATORS.has(locator) && rest[1] !== undefined) {
      const name = flagValue(rest, '--name');
      return { when: 'before', target: selectorTarget(locator as SelectorKind, rest[1], { ...(name !== undefined ? { name } : {}), ...(rest.includes('--exact') ? { exact: true } : {}) }) };
    }
    return { when: 'after' }; // first, last, nth: the element is only known once it has focus
  }
  return undefined;
}

/** A typed event that puts text into a field: `fill` and `type` (the target, or the focused field when there is none) and a single-key `press`. */
export function typedTypingCheck(kind: string, target: string | undefined, payload: unknown): TypingCheck | undefined {
  if (kind === 'fill' || kind === 'type') return { when: 'before', target };
  if (kind === 'press' && isPrintableKey(typeof payload === 'string' ? payload : undefined)) return { when: 'before', target: undefined };
  return undefined;
}
