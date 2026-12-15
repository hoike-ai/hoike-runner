import { identify } from '../screens/identity.js';
import type { PageState, ScreenView } from './types.js';
import { scrubUrl } from '../replay/scrub.js';
import type { SnapshotElement } from '../core/driver.js';
import { dateFieldValue, segmentsText } from './date-value.js';
import { clip, dialogsOf, plain, safeValue } from './util.js';

// One screen as Claude Code sees it (`get_session_screen`). Bounded and redacted: at most 150
// elements, 120 text lines or 4 000 characters, no secret value, no token-shaped string.

export const SCREEN_LIMITS = { elements: 150, textLines: 120, textChars: 4000, lineChars: 400, alerts: 10 } as const;
/** `detail: "full"` raises the bounds: still bounded, so one call cannot flood a response. */
export const FULL_LIMITS = { elements: 600, textLines: 400, textChars: 16_000, lineChars: 1000, alerts: 20 } as const;

/** What a look returns. `summary` is counts, dialogs and alerts; `normal` is the default; `full` raises the bounds. `text` and `elements` can be switched off or on. */
export interface ScreenViewOptions {
  detail?: 'summary' | 'normal' | 'full';
  text?: boolean;
  elements?: boolean;
}

/**
 * The element list with each date, time and date-time field as ONE line named by its label (`date "Date" = "2026-12-01"`), which
 * is the name `setDate` and the value conditions take, in place of its month, day and year spinbuttons.
 */
function withDateFields(snap: PageState['snapshot']): SnapshotElement[] {
  const fields = snap.dateFields ?? [];
  if (fields.length === 0) return snap.elements;
  const byFirst = new Map(fields.map((f) => [f.segments[0]?.ref, f]));
  const folded = new Set(fields.flatMap((f) => f.segments.map((s) => s.ref)));
  const line = (f: (typeof fields)[number], ref: string): SnapshotElement => {
    const value = dateFieldValue(f) ?? (f.segments.every((s) => s.value === '') ? undefined : `incomplete: ${segmentsText(f)}`);
    return { ref, role: f.kind, name: f.name, ...(f.region.length > 0 ? { region: f.region } : {}), ...(value !== undefined ? { value } : {}) };
  };
  const out = snap.elements.flatMap((e): SnapshotElement[] => {
    const f = byFirst.get(e.ref);
    return f ? [line(f, e.ref)] : folded.has(e.ref) ? [] : [e];
  });
  // A field whose first segment is not among the elements still gets its line, at the end.
  for (const f of fields) if (!snap.elements.some((e) => e.ref === f.segments[0]?.ref)) out.push(line(f, f.segments[0]?.ref ?? ''));
  return out;
}

export function buildScreenView(state: PageState, viewport: { width: number; height: number }, opts: ScreenViewOptions = {}): ScreenView {
  const snap = state.snapshot;
  const detail = opts.detail ?? 'normal';
  const limits = detail === 'full' ? FULL_LIMITS : SCREEN_LIMITS;
  const wantElements = opts.elements ?? detail !== 'summary';
  const wantText = opts.text ?? detail !== 'summary';
  const identified = wantElements ? identify(withDateFields(snap)).slice(0, limits.elements) : [];

  const elements: ScreenView['elements'] = identified.map((e) => {
    const value = safeValue(e.name, e.value);
    return {
      identity: plain(e.identity, 240),
      role: e.role,
      ...(e.name !== undefined ? { name: plain(e.name, 200) } : {}),
      ...(e.region !== undefined && e.region.length > 0 ? { region: e.region } : {}),
      ...(e.ordinal !== undefined ? { ordinal: e.ordinal } : {}),
      ...(value !== undefined ? { value } : {}),
      ...(e.options !== undefined ? { options: e.options.map((o) => ({ label: plain(o.label, 120), selected: o.selected })) } : {}),
      ...(e.states !== undefined && e.states.length > 0 ? { states: e.states } : {}),
    };
  });

  const text: string[] = [];
  let chars = 0;
  for (const l of snap.text ?? []) {
    if (!wantText) break;
    const t = plain(clip(l.text.trim(), limits.lineChars), limits.lineChars);
    if (t === '') continue;
    if (text.length >= limits.textLines || chars + t.length > limits.textChars) break;
    text.push(t);
    chars += t.length;
  }

  const alerts = snap.elements
    .filter((e) => (e.role === 'alert' || e.role === 'alertdialog') && e.name !== undefined && e.name !== '')
    .map((e) => plain(e.name!, 200))
    .slice(0, limits.alerts);

  return {
    url: scrubUrl(state.url),
    route: state.route,
    viewport,
    dialogs: dialogsOf(snap),
    elements,
    text,
    alerts,
    counts: { elements: snap.elements.length, textLines: (snap.text ?? []).length },
  };
}
