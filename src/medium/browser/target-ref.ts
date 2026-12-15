// Targets other than `@ref`. A step's target travels in `EngineEvent.target.ref`, so a selector is
// encoded in that one string: `@e12` (a ref from the latest snapshot), a bare string (a CSS selector), or
// `sel:<kind>[.exact]:<value>` for agent-browser's semantic locators. Role targets carry their accessible name after
// a second colon: `sel:role:button:More options`.

import { SELECTOR_KINDS, type SelectorKind } from '../../control/types.js';

export interface ParsedTarget {
  /** `ref` for `@e12`, otherwise the selector kind. */
  kind: SelectorKind;
  /** The ref, the CSS selector, the text, label, placeholder, alt, title, test id, or the ARIA role. */
  value: string;
  /** The accessible name filter of a `role` target. */
  name?: string;
  /** Require an exact text match (`text`, `label`, `placeholder`, `alt`, `title`, `role` name). */
  exact?: boolean;
}

/** Encode a selector target as the string a step carries in `target.ref`. A `ref` is normalized to `@e12`. */
export function selectorTarget(kind: SelectorKind, value: string, opts: { name?: string; exact?: boolean } = {}): string {
  if (kind === 'ref') return value.startsWith('@') ? value : `@${value}`;
  if (kind === 'css') return value.startsWith('@') || value.startsWith('sel:') ? `sel:css:${value}` : value;
  const k = opts.exact === true ? `${kind}.exact` : kind;
  return kind === 'role' ? `sel:${k}:${value}${opts.name !== undefined ? `:${opts.name}` : ''}` : `sel:${k}:${value}`;
}

export function parseTarget(ref: string): ParsedTarget {
  if (ref.startsWith('@')) return { kind: 'ref', value: ref };
  const m = /^sel:([a-z]+)(\.exact)?:([\s\S]*)$/.exec(ref);
  if (!m || m[1] === 'ref' || !(SELECTOR_KINDS as readonly string[]).includes(m[1]!)) return { kind: 'css', value: ref };
  const kind = m[1] as SelectorKind;
  const exact = m[2] !== undefined;
  if (kind === 'role') {
    const i = m[3]!.indexOf(':');
    const role = i < 0 ? m[3]! : m[3]!.slice(0, i);
    return { kind, value: role, ...(i >= 0 ? { name: m[3]!.slice(i + 1) } : {}), ...(exact ? { exact } : {}) };
  }
  return { kind, value: m[3]!, ...(exact ? { exact } : {}) };
}

/** True when agent-browser addresses the target with `find <locator> …` rather than as a plain selector argument. */
export const isFindTarget = (t: ParsedTarget): boolean => t.kind !== 'ref' && t.kind !== 'css';

/** The `find` arguments up to and including the locator value: `['find', 'label', 'Title']`, plus any flags after the action. */
export function findArgs(t: ParsedTarget, action: string, text?: string): string[] {
  return [
    'find', t.kind, t.value, action,
    ...(text !== undefined ? [text] : []),
    ...(t.name !== undefined ? ['--name', t.name] : []),
    ...(t.exact === true ? ['--exact'] : []),
  ];
}

/** An XPath string literal for `v` (agent-browser reads `xpath=…` selectors). */
function xpathLiteral(v: string): string {
  if (!v.includes('"')) return `"${v}"`;
  if (!v.includes("'")) return `'${v}'`;
  return `concat(${v.split('"').map((part) => `"${part}"`).join(`, '"', `)})`;
}

/**
 * A plain selector that reads (without acting) the element a semantic locator names, for the places `find` cannot be
 * used because it always acts (`inspect`, link checks). `find … focus` does not exist in 0.27.0 and the marker `find`
 * leaves is removed after its action, so the locators are written out: attribute selectors for test id, placeholder,
 * alt and title; XPath for text and label. A `role` target has no selector form (the driver resolves it from the
 * snapshot) and returns undefined. Matching is by substring unless `exact`, like `find`.
 */
export function selectorExpression(t: ParsedTarget): string | undefined {
  const v = t.value;
  const op = t.exact === true ? '=' : '*=';
  switch (t.kind) {
    case 'ref':
    case 'css':
      return v;
    case 'testid':
      return `[data-testid=${JSON.stringify(v)}]`;
    case 'placeholder':
    case 'alt':
    case 'title':
      return `[${t.kind}${op}${JSON.stringify(v)}]`;
    case 'text': {
      const lit = xpathLiteral(v);
      return `xpath=(//*[text()[${t.exact === true ? `normalize-space(.)=${lit}` : `contains(normalize-space(.), ${lit})`}]])[1]`;
    }
    case 'label': {
      const lit = xpathLiteral(v);
      const match = t.exact === true ? `normalize-space(.)=${lit}` : `contains(normalize-space(.), ${lit})`;
      return `xpath=(//*[@id=//label[${match}]/@for] | //label[${match}]//*[self::input or self::select or self::textarea] | //*[@aria-label=${lit}])[1]`;
    }
    case 'role':
      return undefined;
  }
}
