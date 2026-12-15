import type { A11ySnapshot, Landmark } from '../core/driver.js';
import { abstractRoute } from '../abstraction/route-pattern.js';
import type { PageState } from './types.js';
import { redactText } from '../replay/scrub.js';

// Small pure helpers shared by the step engine. No I/O.

/** What a response shows in place of a secret field's value. */
export const HIDDEN = '[hidden]';

/** Field names the engine never fills, types into, reads the value of, or echoes. */
const SENSITIVE_NAME = /(password|passcode|secret|token|\botp\b|verification\s*code)/i;

export function isSensitiveName(name: string | undefined): boolean {
  return name !== undefined && SENSITIVE_NAME.test(name);
}

/** A value safe to put in a response: hidden for a sensitive field, else redacted and clipped. */
export function safeValue(name: string | undefined, value: string | undefined, max = 200): string | undefined {
  if (value === undefined) return undefined;
  return isSensitiveName(name) ? HIDDEN : redactText(value, max);
}

/** Collapse every whitespace run to one space and trim. */
export function collapse(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

export function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

/** Plain, redacted, bounded text for `expected` and `actual` strings. */
export function plain(text: string, max = 300): string {
  return redactText(text, max);
}

/** One landmark in words: `dialog "Plan a study"`, `main`. */
export function landmarkLabel(l: Landmark): string {
  return l.name !== undefined && l.name !== '' ? `${l.role} "${l.name}"` : l.role;
}

export function pageStateOf(snapshot: A11ySnapshot, now: () => Date = () => new Date()): PageState {
  return { url: snapshot.url, route: abstractRoute(snapshot.url), snapshot, takenAt: now().toISOString() };
}

/** The open dialogs: the snapshot's own list, else any dialog landmark some element sits in. */
export function dialogsOf(snapshot: A11ySnapshot): Landmark[] {
  if (snapshot.dialogs !== undefined) return snapshot.dialogs;
  const seen = new Map<string, Landmark>();
  for (const e of snapshot.elements) {
    for (const l of e.region ?? []) {
      if (l.role === 'dialog' || l.role === 'alertdialog') seen.set(`${l.role}\u0000${l.name ?? ''}`, l);
    }
  }
  return [...seen.values()];
}

/** A field's value as the snapshot shows it: its own, else the selected option's label. */
export function valueOfElement(e: { value?: string; options?: Array<{ label: string; selected: boolean }> }): string | undefined {
  if (e.value !== undefined) return e.value;
  const picked = e.options?.filter((o) => o.selected).map((o) => o.label);
  return picked !== undefined && picked.length > 0 ? picked.join(', ') : undefined;
}

/** Origin-relative path (query kept, scrubbed by the caller) of an address, or the input when it is not an address. */
export function pathOfUrl(url: string): string {
  try {
    const u = new URL(url, 'http://relative.invalid');
    return `${u.pathname}${u.search}`;
  } catch {
    return url;
  }
}

/** A path without a trailing slash (the root stays `/`). */
export function trimSlash(path: string): string {
  return path.length > 1 && path.endsWith('/') ? path.slice(0, -1) : path;
}
