import { dateSegmentValues, type DateField, type DateFieldKind } from '../core/driver.js';

// A native date, time or date-time field is a group of spinbutton segments. These helpers say what it holds in the one
// form `setDate` takes, and compare it the way the setDate value guard does. Pure.

/** What a `setDate` payload looks like for a kind of field. */
export const DATE_FORMAT: Record<DateFieldKind, string> = { date: 'YYYY-MM-DD', time: 'HH:MM', datetime: 'YYYY-MM-DDTHH:MM' };

const seg = (f: DateField, unit: string): string => f.segments.find((s) => s.unit === unit)?.value ?? '';

/** The field's value as `setDate` takes it (`YYYY-MM-DD`, `HH:MM` in 24 hours, or `YYYY-MM-DDTHH:MM`), or undefined while any segment is still empty. */
export function dateFieldValue(f: DateField): string | undefined {
  let date: string | undefined;
  let time: string | undefined;
  if (f.kind !== 'time') {
    const [y, mo, d] = [seg(f, 'year'), seg(f, 'month'), seg(f, 'day')];
    if (y === '' || mo === '' || d === '') return undefined;
    date = `${y.padStart(4, '0')}-${mo.padStart(2, '0')}-${d.padStart(2, '0')}`;
  }
  if (f.kind !== 'date') {
    const [h, mi, ap] = [seg(f, 'hour'), seg(f, 'minute'), seg(f, 'ampm')];
    if (h === '' || mi === '') return undefined;
    let hour = Number(h);
    if (f.segments.some((s) => s.unit === 'ampm')) {
      if (ap === '') return undefined;
      hour = (hour % 12) + (ap.toUpperCase().startsWith('P') ? 12 : 0);
    }
    time = `${String(hour).padStart(2, '0')}:${mi.padStart(2, '0')}`;
  }
  return f.kind === 'date' ? date : f.kind === 'time' ? time : `${date}T${time}`;
}

/** What each segment shows, in words: `month 12, day (empty), year 2026`. */
export function segmentsText(f: DateField): string {
  return f.segments.map((s) => `${s.unit} ${s.value === '' ? '(empty)' : s.value}`).join(', ');
}

/** True when every segment `expected` names shows that value (numbers compared as numbers, AM/PM ignoring case). */
export function sameSegments(field: DateField, expected: ReturnType<typeof dateSegmentValues>): boolean {
  for (const [unit, want] of Object.entries(expected)) {
    const s = field.segments.find((x) => x.unit === unit);
    if (!s || s.value === '') return false;
    if (unit === 'ampm' ? s.value.toUpperCase() !== String(want).toUpperCase() : Number(s.value) !== Number(want)) return false;
  }
  return true;
}

/** Does the field hold `want`? A value `setDate` would accept is compared segment by segment; anything else is compared as written. */
export function dateFieldEquals(field: DateField, want: string): boolean {
  const w = want.trim();
  try {
    return sameSegments(field, dateSegmentValues(field, w));
  } catch {
    return dateFieldValue(field) === w;
  }
}
