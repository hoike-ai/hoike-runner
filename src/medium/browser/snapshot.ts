import { createHash } from 'node:crypto';
import type {
  A11ySnapshot,
  DateField,
  DateFieldKind,
  DateSegment,
  DateUnit,
  ElementOption,
  ElementState,
  Landmark,
  SnapshotElement,
  TextLine,
} from '../../core/driver.js';

export interface AgentSnapshotData {
  origin: string;
  refs: Record<string, { name?: string; role: string }>;
  snapshot: string;
}

// NOTE: content-hash placeholder over the INTERACTIVE elements only (role and name, in document order), exactly
// what `snapshot -i` saw. `snapshot -c` also carries non-interactive text (counters, carousels, countdowns), which
// must never move the sig: withSettleOnNavigate waits for two identical sigs. Live runs replace it with the
// semantic UIStateSig (semantic-sig.ts), also built from role and name only.
export function snapshotSig(elements: ReadonlyArray<{ role: string; name?: string }>): string {
  const norm = elements.map((e) => `${e.role}\u0000${e.name ?? ''}`).join('\u0001');
  return 'ab:' + createHash('sha1').update(norm).digest('hex');
}

/** Roles whose subtree is a region of the page. A frame is its own document, so it counts too. */
export const LANDMARK_ROLES: ReadonlySet<string> = new Set([
  'banner', 'navigation', 'main', 'complementary', 'contentinfo', 'region', 'form', 'search', 'dialog', 'alertdialog', 'iframe',
]);

/** One line of the tree, with the context the extended parse needs. */
interface TreeNode {
  index: number;
  depth: number;
  role: string;
  name?: string;
  ref?: string;
  /** Bracket attributes: `{ ref: 'e9', expanded: 'false', selected: true }`. */
  attrs: Record<string, string | true>;
  /** The text after the colon (`textbox "Title" [ref=e8]: Chapter 3-4`), continuation lines included. */
  value?: string;
  /** Landmark ancestors, outermost first (not including this node). */
  region: Landmark[];
  parent: number;
}

// `- link "For members" [ref=e6]`, `- banner`, `- Iframe [ref=e1]`, `- heading "Pricing" [level=1, ref=e2]`,
// `- combobox "Cadence" [expanded=false, ref=e9]: Weekly`, `- Date "Date": 2026-12-01`
const LINE = /^( *)- ([^\s"[]+)(?: "((?:[^"\\]|\\.)*)")?(.*)$/;
const REST = /^\s*(?:\[([^\]]*)\])?\s*(?::\s?(.*))?$/;

function unquote(raw: string): string {
  try {
    return JSON.parse(`"${raw}"`) as string;
  } catch {
    return raw.replace(/\\(.)/g, '$1');
  }
}

/** The tree lines as nodes. A line that is not a tree line continues the previous node's value (a textarea's second line). Never throws. */
function parseTree(text: string): TreeNode[] {
  const nodes: TreeNode[] = [];
  const stack: Array<{ node: number; depth: number; landmark?: Landmark }> = [];
  for (const line of text.split('\n')) {
    const m = LINE.exec(line);
    if (!m) {
      // Not a tree line: the rest of a multi-line value (a continuation of the previous node), else noise.
      const prev = nodes[nodes.length - 1];
      if (prev && prev.value !== undefined) prev.value += `\n${line}`;
      continue;
    }
    const [, indent, role, quoted, rest] = m;
    const depth = (indent ?? '').length / 2;
    const r = REST.exec(rest ?? '');
    const attrs: Record<string, string | true> = {};
    for (const part of (r?.[1] ?? '').split(',')) {
      const t = part.trim();
      if (t === '') continue;
      const eq = t.indexOf('=');
      if (eq < 0) attrs[t] = true;
      else attrs[t.slice(0, eq)] = t.slice(eq + 1);
    }
    while (stack.length > 0 && stack[stack.length - 1]!.depth >= depth) stack.pop();
    const ref = typeof attrs['ref'] === 'string' && /^e\d+$/.test(attrs['ref']) ? attrs['ref'] : undefined;
    const node: TreeNode = {
      index: nodes.length,
      depth,
      role: role!,
      ...(quoted !== undefined && quoted !== '' ? { name: unquote(quoted) } : {}),
      ...(ref !== undefined ? { ref } : {}),
      attrs,
      ...(r?.[2] !== undefined ? { value: r[2] } : {}),
      region: stack.flatMap((s) => (s.landmark ? [s.landmark] : [])),
      parent: stack.length > 0 ? stack[stack.length - 1]!.node : -1,
    };
    nodes.push(node);
    const lower = role!.toLowerCase();
    stack.push({
      node: node.index,
      depth,
      ...(LANDMARK_ROLES.has(lower) ? { landmark: { role: lower, ...(node.name !== undefined ? { name: node.name } : {}) } } : {}),
    });
  }
  return nodes;
}

/** The last index (exclusive) of the subtree rooted at `i`. */
function subtreeEnd(nodes: TreeNode[], i: number): number {
  let j = i + 1;
  while (j < nodes.length && nodes[j]!.depth > nodes[i]!.depth) j++;
  return j;
}

/** Field names whose value must never leave the driver. */
const SENSITIVE_NAME = /pass(?:word|code)|secret|token|\botp\b|one[- ]time|verification code/i;

const STATE_ATTRS: ReadonlyArray<[string, string | true, ElementState]> = [
  ['disabled', true, 'disabled'],
  ['checked', 'true', 'checked'],
  ['checked', 'false', 'unchecked'],
  ['checked', 'mixed', 'mixed'],
  ['expanded', 'true', 'expanded'],
  ['expanded', 'false', 'collapsed'],
  ['selected', true, 'selected'],
  ['selected', 'true', 'selected'],
];

function statesOf(node: TreeNode): ElementState[] {
  const out: ElementState[] = [];
  for (const [key, want, state] of STATE_ATTRS) if (node.attrs[key] === want && !out.includes(state)) out.push(state);
  return out;
}

const OPTION_PARENTS: ReadonlySet<string> = new Set(['combobox', 'listbox']);

function optionsOf(nodes: TreeNode[], i: number): ElementOption[] | undefined {
  if (!OPTION_PARENTS.has(nodes[i]!.role.toLowerCase())) return undefined;
  const out: ElementOption[] = [];
  for (let j = i + 1; j < subtreeEnd(nodes, i); j++) {
    const n = nodes[j]!;
    if (n.role.toLowerCase() === 'option' && n.name !== undefined) out.push({ label: n.name, selected: n.attrs['selected'] === true || n.attrs['selected'] === 'true' });
  }
  return out.length > 0 ? out : undefined;
}

const DATE_GROUPS: Readonly<Record<string, DateFieldKind>> = { date: 'date', datetime: 'datetime', inputtime: 'time' };

const UNIT_BY_WORD: Readonly<Record<string, DateUnit>> = {
  month: 'month', day: 'day', year: 'year', hours: 'hour', hour: 'hour', minutes: 'minute', minute: 'minute', 'am/pm': 'ampm',
};

/** Segment text as the page shows it -> the padded form `dateSegmentValues` produces ('' when the segment is empty). */
function segmentValue(unit: DateUnit, shown: string, complete: boolean): string {
  const v = shown.trim();
  // The AM/PM segment shows its value as 0 (empty), 1 (AM) or 2 (PM) in 0.27.0; accept the words too.
  if (unit === 'ampm') return v === '1' ? 'AM' : v === '2' ? 'PM' : /^(am|pm)$/i.test(v) ? v.toUpperCase() : '';
  // An empty numeric segment shows `0`. Only a complete field (the group itself has a value) can really hold a 0.
  if (v === '' || (v === '0' && !complete)) return '';
  if (unit === 'year') return v.padStart(4, '0');
  return v.padStart(2, '0');
}

function dateFieldOf(nodes: TreeNode[], i: number, kind: DateFieldKind): DateField | undefined {
  const group = nodes[i]!;
  const complete = (group.value ?? '').trim() !== '';
  const segments: DateSegment[] = [];
  for (let j = i + 1; j < subtreeEnd(nodes, i); j++) {
    const n = nodes[j]!;
    if (n.role.toLowerCase() !== 'spinbutton' || n.ref === undefined) continue;
    const unit = UNIT_BY_WORD[(n.name ?? '').trim().split(/\s+/)[0]?.toLowerCase() ?? ''];
    if (unit === undefined) continue;
    segments.push({ ref: `@${n.ref}`, unit, value: segmentValue(unit, n.value ?? '', complete) });
  }
  if (segments.length === 0) return undefined;
  return { name: group.name ?? '', kind, region: group.region.map((l) => ({ ...l })), segments };
}

/** Inline wrappers: their text joins the surrounding line. */
const INLINE_ROLES: ReadonlySet<string> = new Set(['strong', 'emphasis', 'mark', 'code', 'subscript', 'superscript', 'insertion', 'deletion', 'abbr', 'inlinetextbox']);
/** Controls whose own text is their value, echoed as StaticText children. */
const ENTRY_ROLES: ReadonlySet<string> = new Set(['textbox', 'searchbox', 'combobox', 'spinbutton', 'slider']);
const norm = (s: string): string => s.replace(/\s+/g, ' ').trim().toLowerCase();

/** True when `text` only repeats a name the tree already shows (a button's label, a field's label). */
function repeatsAName(nodes: TreeNode[], textNode: TreeNode): boolean {
  const t = norm(textNode.name ?? '');
  if (t === '') return true;
  const parent = nodes[textNode.parent];
  const says = (name: string | undefined): boolean => {
    const n = norm(name ?? '');
    return n !== '' && (n.includes(t) || (n.length >= 3 && t.includes(n)));
  };
  if (!parent) return false;
  if (says(parent.name)) return true;
  const role = parent.role.toLowerCase();
  // A fieldset's name IS its legend, and a group is no element: its text is said here or nowhere. Only a named element that says it (one with a ref) makes it a repeat.
  if (role === 'legend') return nodes[parent.parent]?.ref !== undefined && says(nodes[parent.parent]?.name);
  if (role === 'labeltext') {
    for (let j = parent.index + 1; j < subtreeEnd(nodes, parent.index); j++) {
      const n = nodes[j]!;
      if (n.role !== 'StaticText' && says(n.name)) return true;
    }
  }
  return false;
}

/** Visible text lines, one per run of text inside one block, each with its landmark region. */
function textLinesOf(nodes: TreeNode[]): TextLine[] {
  const out: TextLine[] = [];
  let acc: { block: number; text: string; region: Landmark[] } | undefined;
  const flush = (): void => {
    if (acc) {
      const text = acc.text.replace(/\s+/g, ' ').trim();
      if (text !== '') out.push({ text, region: acc.region.map((l) => ({ ...l })) });
    }
    acc = undefined;
  };
  // Inside a text field (its value echoed) or a date field (its "/" and ":" separators): not page text.
  const insideEntry = (n: TreeNode): boolean => {
    for (let p = n.parent; p >= 0; p = nodes[p]!.parent) {
      const role = nodes[p]!.role.toLowerCase();
      if (ENTRY_ROLES.has(role) || DATE_GROUPS[role] !== undefined) return true;
    }
    return false;
  };
  for (const n of nodes) {
    const lower = n.role.toLowerCase();
    if (n.role === 'StaticText') {
      if (insideEntry(n) || repeatsAName(nodes, n) || !/[\p{L}\p{N}]/u.test(n.name ?? '')) continue;
      let block = n.parent;
      while (block >= 0 && INLINE_ROLES.has(nodes[block]!.role.toLowerCase())) block = nodes[block]!.parent;
      if (acc && acc.block !== block) flush();
      acc ??= { block, text: '', region: n.region };
      acc.text += n.name ?? '';
    } else if (lower === 'listmarker') {
      // the bullet: neither text nor a boundary
    } else if (!INLINE_ROLES.has(lower)) {
      flush();
    }
  }
  flush();
  return out;
}

/**
 * Roles and names come from the `refs` map (as they always did, so structural signatures are unchanged);
 * the tree text supplies document order, each element's landmark region and, for live authoring, values,
 * options, states, page text lines, open dialogs and date fields. A ref the tree does not mention gets no region
 * and goes last; text that cannot be parsed leaves every region and every extended field undefined.
 *
 * The tree must be a plain `snapshot`, not `snapshot -c`: in 0.27.0 the compact form keeps only lines that carry a
 * ref or a ": " (and their ancestors), so most page text, such as the "Oops! That date/time overlaps…" warning, is
 * dropped. The refs map is identical in both forms (checked on four pages), so the signature does not move.
 */
export function parseSnapshot(raw: AgentSnapshotData, url: string): A11ySnapshot {
  let nodes: TreeNode[] = [];
  try {
    nodes = parseTree(raw.snapshot);
  } catch {
    /* no ancestry; the run continues as before */
  }
  const byRef = new Map<string, TreeNode>();
  for (const n of nodes) if (n.ref !== undefined && !byRef.has(n.ref)) byRef.set(n.ref, n);
  const parsed = nodes.length > 0;

  const dateFields: DateField[] = [];
  const segmentValues = new Map<string, string>();
  if (parsed) {
    for (const n of nodes) {
      const kind = DATE_GROUPS[n.role.toLowerCase()];
      if (kind === undefined) continue;
      const field = dateFieldOf(nodes, n.index, kind);
      if (!field) continue;
      dateFields.push(field);
      for (const seg of field.segments) segmentValues.set(seg.ref, seg.value);
    }
  }

  const entries = Object.entries(raw.refs).map(([key, v], i) => ({ key, v, i }));
  entries.sort((a, b) => {
    const oa = byRef.get(a.key)?.index ?? Number.MAX_SAFE_INTEGER;
    const ob = byRef.get(b.key)?.index ?? Number.MAX_SAFE_INTEGER;
    return oa - ob || a.i - b.i;
  });
  const elements: SnapshotElement[] = entries.map(({ key, v }) => {
    const node = byRef.get(key);
    const region = node?.region;
    // A date segment's value is the normalized one ('' while empty), so it compares with `dateSegmentValues`.
    const shown = segmentValues.has(`@${key}`) ? segmentValues.get(`@${key}`) : node?.value;
    const sensitive = SENSITIVE_NAME.test(v.name ?? '');
    const value = shown === undefined || shown === '' ? undefined : sensitive ? '[hidden]' : shown;
    const options = node ? optionsOf(nodes, node.index) : undefined;
    const states = node ? statesOf(node) : [];
    return {
      ref: `@${key}`,
      role: v.role,
      ...(v.name !== undefined ? { name: v.name } : {}),
      ...(region !== undefined ? { region } : {}),
      ...(value !== undefined ? { value } : {}),
      ...(options !== undefined ? { options } : {}),
      ...(states.length > 0 ? { states } : {}),
    };
  });
  return {
    url,
    sig: snapshotSig(elements),
    elements,
    ...(parsed
      ? {
          text: textLinesOf(nodes),
          dialogs: nodes.filter((n) => n.role.toLowerCase() === 'dialog' || n.role.toLowerCase() === 'alertdialog').map((n) => ({ role: n.role.toLowerCase(), ...(n.name !== undefined ? { name: n.name } : {}) })),
          dateFields,
        }
      : {}),
  };
}
