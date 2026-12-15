import type { Landmark, SnapshotElement } from '../core/driver.js';
import type { DiffCandidate } from '../core/types.js';

/**
 * An element's identity on a screen: role + accessible name + landmark region, plus an ordinal only while
 * those three are still shared with another element. Pure; the one place identity is derived.
 */

export interface IdentifiedElement extends SnapshotElement {
  /** 1-based, document order. Present only when (role, name, region) is shared. */
  ordinal?: number;
  /** `link "For members" in banner > navigation "Main"`, with `#2` when an ordinal is present. */
  identity: string;
}

/** The serialisable form used in diffs, MCP output and fix guards. */
export type Candidate = DiffCandidate;

/** The element a step acted on (recorded on the transcript entry). */
export interface ResolvedTarget extends Candidate {
  ref: string;
}

const quote = (s: string): string => `"${s.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;

/** `banner > navigation "Main"`. [] is `page` (in no landmark); undefined is `unknown` (no ancestry). */
export function regionLabel(region: Landmark[] | undefined): string {
  if (region === undefined) return 'unknown';
  if (region.length === 0) return 'page';
  return region.map((l) => (l.name !== undefined && l.name !== '' ? `${l.role} ${quote(l.name)}` : l.role)).join(' > ');
}

/** The inverse of regionLabel for the editable forms: `banner > navigation "Main"` -> segments. `page` and blank are []. */
export function parseRegionLabel(text: string): Landmark[] | undefined {
  const t = text.trim();
  if (t === '' || t === 'page') return [];
  if (t === 'unknown') return undefined;
  const out: Landmark[] = [];
  for (const part of splitTop(t)) {
    const m = /^([A-Za-z][\w-]*)(?:\s+"((?:[^"\\]|\\.)*)")?$/.exec(part.trim());
    if (!m) return undefined;
    const name = m[2] === undefined ? undefined : m[2].replace(/\\(.)/g, '$1');
    out.push({ role: m[1]!.toLowerCase(), ...(name !== undefined && name !== '' ? { name } : {}) });
  }
  return out;
}

/** Split on `>` outside quotes. */
function splitTop(t: string): string[] {
  const parts: string[] = [];
  let cur = '';
  let inQ = false;
  for (let i = 0; i < t.length; i++) {
    const c = t[i]!;
    if (c === '\\' && inQ) { cur += c + (t[i + 1] ?? ''); i++; continue; }
    if (c === '"') inQ = !inQ;
    if (c === '>' && !inQ) { parts.push(cur); cur = ''; continue; }
    cur += c;
  }
  parts.push(cur);
  return parts;
}

export function identityText(role: string, name: string | undefined, region: Landmark[] | undefined, ordinal: number | undefined): string {
  const who = name !== undefined && name !== '' ? `${role} ${quote(name)}` : `${role} (no name)`;
  return `${who} in ${regionLabel(region)}${ordinal !== undefined ? ` #${String(ordinal)}` : ''}`;
}

const tupleKey = (e: SnapshotElement): string => JSON.stringify([e.role, e.name ?? '', e.region === undefined ? null : e.region.map((l) => [l.role, l.name ?? ''])]);

/** Adds `identity` to every element and `ordinal` to those whose (role, name, region) tuple is shared. */
export function identify(elements: readonly SnapshotElement[]): IdentifiedElement[] {
  const count = new Map<string, number>();
  for (const e of elements) count.set(tupleKey(e), (count.get(tupleKey(e)) ?? 0) + 1);
  const seen = new Map<string, number>();
  return elements.map((e) => {
    const k = tupleKey(e);
    const shared = (count.get(k) ?? 0) > 1;
    const ordinal = shared ? (seen.set(k, (seen.get(k) ?? 0) + 1), seen.get(k)!) : undefined;
    return { ...e, ...(ordinal !== undefined ? { ordinal } : {}), identity: identityText(e.role, e.name, e.region, ordinal) };
  });
}

/**
 * Does an element's region satisfy a locator's? The locator's segments must appear in order (a subsequence)
 * in the element's region; roles must be equal and names equal when the locator gives one. `[]` matches only
 * an element in no landmark. An element with no ancestry (undefined) matches nothing.
 */
export function matchesRegion(elementRegion: Landmark[] | undefined, locatorRegion: Landmark[]): boolean {
  if (elementRegion === undefined) return false;
  if (locatorRegion.length === 0) return elementRegion.length === 0;
  let i = 0;
  for (const seg of elementRegion) {
    const want = locatorRegion[i];
    if (want === undefined) break;
    if (seg.role === want.role && (want.name === undefined || seg.name === want.name)) i++;
  }
  return i === locatorRegion.length;
}

export function candidateOf(el: IdentifiedElement): Candidate {
  return {
    role: el.role,
    ...(el.name !== undefined ? { name: el.name } : {}),
    ...(el.region !== undefined ? { region: el.region } : {}),
    ...(el.ordinal !== undefined ? { ordinal: el.ordinal } : {}),
    identity: el.identity,
  };
}

export function targetOf(el: IdentifiedElement): ResolvedTarget {
  return { ref: el.ref, ...candidateOf(el) };
}
