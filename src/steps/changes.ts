import type { Landmark } from '../core/driver.js';
import type { ClassifiedRequest } from '../core/write-policy.js';
import { identify, identityText } from '../screens/identity.js';
import type { ChangeSummary, PageState } from './types.js';
import { scrubUrl } from '../replay/scrub.js';
import { clip, dialogsOf, landmarkLabel, safeValue, plain } from './util.js';

// What a step changed between its before and after page states (live-authoring C3 `ChangeSummary`). The full
// differences decide `none` (the no-change guard); every list in the summary is then bounded for the response.

const MAX_LIST = 15;
const MAX_VALUES = 10;
const MAX_LINES = 10;
const MAX_LINE_CHARS = 200;

type Counts = Map<string, number>;

const count = (items: Iterable<string>): Counts => {
  const m: Counts = new Map();
  for (const i of items) m.set(i, (m.get(i) ?? 0) + 1);
  return m;
};

/** Keys whose count went up from `before` to `after`, repeated once per extra occurrence, in `order`. */
function grew(before: Counts, after: Counts, order: readonly string[]): string[] {
  const out: string[] = [];
  const used = new Map<string, number>();
  for (const k of order) {
    const extra = (after.get(k) ?? 0) - (before.get(k) ?? 0);
    const had = used.get(k) ?? 0;
    if (had < extra) {
      out.push(k);
      used.set(k, had + 1);
    }
  }
  return out;
}

const dialogKey = (l: Landmark): string => landmarkLabel(l);

/** The element identity without its ordinal: the thing a change is about. */
const baseIdentity = (e: { role: string; name?: string | undefined; region?: Landmark[] | undefined }): string => identityText(e.role, e.name, e.region, undefined);

export interface ChangeFacts {
  /** True when nothing observable changed: the no-change guard fails on it. */
  none: boolean;
  summary: ChangeSummary;
}

export function summarizeChanges(before: PageState, after: PageState, writes: ClassifiedRequest[]): ChangeFacts {
  const b = before.snapshot;
  const a = after.snapshot;

  const urlChanged = before.url !== after.url;
  const newScreen = before.route !== after.route;

  const bDialogs = count(dialogsOf(b).map(dialogKey));
  const aDialogs = count(dialogsOf(a).map(dialogKey));
  const dialogsOpened = grew(bDialogs, aDialogs, dialogsOf(a).map(dialogKey));
  const dialogsClosed = grew(aDialogs, bDialogs, dialogsOf(b).map(dialogKey));

  const bEls = identify(b.elements);
  const aEls = identify(a.elements);
  const bBase = bEls.map(baseIdentity);
  const aBase = aEls.map(baseIdentity);
  const added = grew(count(bBase), count(aBase), aBase);
  const removed = grew(count(aBase), count(bBase), bBase);

  // Values and states: elements present in both, matched by identity (ordinal included).
  const bById = new Map(bEls.map((e) => [e.identity, e]));
  const values: ChangeSummary['values'] = [];
  const states: ChangeSummary['states'] = [];
  let valuesTotal = 0;
  for (const e of aEls) {
    const was = bById.get(e.identity);
    if (!was) continue;
    if ((was.value ?? '') !== (e.value ?? '') || JSON.stringify(was.options?.filter((o) => o.selected).map((o) => o.label) ?? []) !== JSON.stringify(e.options?.filter((o) => o.selected).map((o) => o.label) ?? [])) {
      valuesTotal++;
      if (values.length < MAX_VALUES) {
        const bv = safeValue(e.name, was.value ?? was.options?.find((o) => o.selected)?.label);
        const av = safeValue(e.name, e.value ?? e.options?.find((o) => o.selected)?.label);
        values.push({ target: e.identity, ...(bv !== undefined ? { before: bv } : {}), ...(av !== undefined ? { after: av } : {}) });
      }
    }
    const bs = [...(was.states ?? [])].sort();
    const as = [...(e.states ?? [])].sort();
    if (JSON.stringify(bs) !== JSON.stringify(as)) states.push({ target: e.identity, before: bs, after: as });
  }
  // Date fields: their segments are not elements, so a change is a value change on the field.
  const bDates = new Map((b.dateFields ?? []).map((f) => [`${f.kind} "${f.name}"`, f.segments.map((s) => s.value).join('/')]));
  for (const f of a.dateFields ?? []) {
    const key = `${f.kind} "${f.name}"`;
    const was = bDates.get(key);
    const now = f.segments.map((s) => s.value).join('/');
    if (was !== undefined && was !== now) {
      valuesTotal++;
      if (values.length < MAX_VALUES) values.push({ target: key, before: was, after: now });
    }
  }

  // Text lines: by their exact text, document order.
  const bText = (b.text ?? []).map((l) => l.text.trim()).filter((t) => t !== '');
  const aText = (a.text ?? []).map((l) => l.text.trim()).filter((t) => t !== '');
  const textAddedAll = grew(count(bText), count(aText), aText);
  const textRemovedAll = grew(count(aText), count(bText), bText);

  const none =
    !urlChanged &&
    !newScreen &&
    dialogsOpened.length === 0 &&
    dialogsClosed.length === 0 &&
    added.length === 0 &&
    removed.length === 0 &&
    valuesTotal === 0 &&
    states.length === 0 &&
    textAddedAll.length === 0 &&
    textRemovedAll.length === 0 &&
    writes.length === 0;

  const more: NonNullable<ChangeSummary['more']> = {};
  const bound = <T,>(xs: T[], max: number, key: keyof NonNullable<ChangeSummary['more']>): T[] => {
    if (xs.length > max) more[key] = xs.length - max;
    return xs.slice(0, max);
  };
  const line = (t: string): string => plain(clip(t, MAX_LINE_CHARS), MAX_LINE_CHARS);
  if (valuesTotal > MAX_VALUES) more.values = valuesTotal - MAX_VALUES;

  const summary: ChangeSummary = {
    none,
    ...(urlChanged ? { url: { from: scrubUrl(before.url), to: scrubUrl(after.url) } } : {}),
    newScreen,
    dialogsOpened,
    dialogsClosed,
    added: bound(added, MAX_LIST, 'added'),
    removed: bound(removed, MAX_LIST, 'removed'),
    values,
    states: states.slice(0, MAX_VALUES),
    textAdded: bound(textAddedAll, MAX_LINES, 'textAdded').map(line),
    textRemoved: bound(textRemovedAll, MAX_LINES, 'textRemoved').map(line),
    writes,
    ...(Object.keys(more).length > 0 ? { more } : {}),
  };
  return { none, summary };
}
