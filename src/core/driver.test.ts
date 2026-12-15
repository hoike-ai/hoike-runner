import { describe, it, expect } from 'vitest';
import { FixtureDriver, dateSegmentValues, type DateField, type FixtureSpec } from './driver.js';

describe('FixtureDriver', () => {
  const make = () =>
    new FixtureDriver({
      start: 'sig-login',
      states: [
        { sig: 'sig-login', url: '/login', elements: [{ ref: '@login', role: 'button', name: 'Sign in' }] },
        { sig: 'sig-home', url: '/home', elements: [{ ref: '@avatar', role: 'button', name: 'Account' }] },
      ],
      transitions: [
        { fromSig: 'sig-login', eventKind: 'click', targetRef: '@login', toSig: 'sig-home' },
      ],
    });

  it('starts at the start state', async () => {
    const d = make();
    await d.open('/login');
    const snap = await d.snapshot();
    expect(snap.sig).toBe('sig-login');
    expect(snap.elements[0]?.ref).toBe('@login');
  });

  it('transitions on a matching event', async () => {
    const d = make();
    await d.open('/login');
    await d.dispatch({ kind: 'click', target: { ref: '@login' } });
    expect((await d.snapshot()).sig).toBe('sig-home');
  });

  it('is a no-op on an unmatched event', async () => {
    const d = make();
    await d.open('/login');
    await d.dispatch({ kind: 'click', target: { ref: '@nope' } });
    expect((await d.snapshot()).sig).toBe('sig-login');
  });

  it('runs the onEnter side-effect', async () => {
    let fired = 0;
    const d = new FixtureDriver({
      start: 'a',
      states: [{ sig: 'a', url: '/a', elements: [] }, { sig: 'b', url: '/b', elements: [] }],
      transitions: [{ fromSig: 'a', eventKind: 'navigate', toSig: 'b', onEnter: () => { fired += 1; } }],
    });
    await d.open('/a');
    await d.dispatch({ kind: 'navigate' });
    expect(fired).toBe(1);
  });
});

describe('FixtureDriver live-authoring snapshot fields', () => {
  const dateField = (kind: DateField['kind'], units: DateField['segments'][number]['unit'][]): DateField => ({
    name: kind === 'time' ? 'Start time' : 'Date',
    kind,
    region: [{ role: 'main' }],
    segments: units.map((unit, i) => ({ ref: `@${kind}${String(i)}`, unit, value: '' })),
  });
  const spec = (): FixtureSpec => ({
    start: 'form',
    states: [
      {
        sig: 'form',
        url: '/groups/g1/meetings/new',
        elements: [
          { ref: '@cadence', role: 'combobox', name: 'Cadence', value: 'Weekly', options: [{ label: 'Weekly', selected: true }, { label: 'Biweekly', selected: false }], states: ['expanded'] },
          { ref: '@title', role: 'textbox', name: 'Title', value: 'Chapter 3-4', states: ['disabled'] },
          { ref: '@save', role: 'button', name: 'Save' },
        ],
        text: [{ text: 'Oops! That date/time overlaps another meeting.', region: [{ role: 'main' }] }],
        dialogs: [{ role: 'dialog', name: 'Plan a study' }],
        dateFields: [dateField('date', ['month', 'day', 'year']), dateField('time', ['hour', 'minute', 'ampm']), dateField('datetime', ['month', 'day', 'year', 'hour', 'minute'])],
      },
      { sig: 'plain', url: '/plain', elements: [{ ref: '@a', role: 'link', name: 'A' }] },
    ],
    transitions: [],
  });

  it('FixtureDriver passes text, values, options, dialogs and date fields through', async () => {
    const d = new FixtureDriver(spec());
    const snap = await d.snapshot();
    expect(snap.elements[0]).toEqual({
      ref: '@cadence', role: 'combobox', name: 'Cadence', value: 'Weekly',
      options: [{ label: 'Weekly', selected: true }, { label: 'Biweekly', selected: false }], states: ['expanded'],
    });
    expect(snap.elements[1]).toMatchObject({ value: 'Chapter 3-4', states: ['disabled'] });
    expect(snap.elements[2]).toEqual({ ref: '@save', role: 'button', name: 'Save' });
    expect(snap.text).toEqual([{ text: 'Oops! That date/time overlaps another meeting.', region: [{ role: 'main' }] }]);
    expect(snap.dialogs).toEqual([{ role: 'dialog', name: 'Plan a study' }]);
    expect(snap.dateFields?.map((f) => f.kind)).toEqual(['date', 'time', 'datetime']);
    expect(snap.dateFields?.[0]?.segments.map((s) => [s.ref, s.unit])).toEqual([['@date0', 'month'], ['@date1', 'day'], ['@date2', 'year']]);
  });

  it('leaves the new fields off a state that has none, so existing snapshots are unchanged', async () => {
    const d = new FixtureDriver({ ...spec(), start: 'plain' });
    expect(await d.snapshot()).toEqual({ url: '/plain', sig: 'plain', elements: [{ ref: '@a', role: 'link', name: 'A' }] });
  });

  it('returns copies, so a caller cannot change the fixture state', async () => {
    const d = new FixtureDriver(spec());
    const snap = await d.snapshot();
    snap.elements[0]!.options![0]!.selected = false;
    snap.dateFields![0]!.segments[0]!.value = 'x';
    const again = await d.snapshot();
    expect(again.elements[0]?.options?.[0]?.selected).toBe(true);
    expect(again.dateFields?.[0]?.segments[0]?.value).toBe('');
  });

  it('FixtureDriver records setDevice and applies setDateField', async () => {
    const d = new FixtureDriver(spec());
    expect(await d.setDevice('iPhone 15')).toEqual({ width: 393, height: 852, scale: 3, mobile: true });
    expect(await d.setDevice({ width: 500, height: 900, scale: 2 })).toEqual({ width: 500, height: 900, scale: 2, mobile: false });
    expect(d.deviceCalls).toEqual(['iPhone 15', { width: 500, height: 900, scale: 2 }]);
    expect((await d.elementBoxes()).viewport).toEqual({ width: 500, height: 900 });

    const fields = (await d.snapshot()).dateFields!;
    await d.setDateField(fields[0]!, '2026-12-01');
    await d.setDateField(fields[1]!, '18:05');
    await d.setDateField(fields[2]!, '2026-12-01T18:05');
    const after = (await d.snapshot()).dateFields!;
    expect(after[0]?.segments.map((s) => s.value)).toEqual(['12', '01', '2026']);
    expect(after[1]?.segments.map((s) => s.value)).toEqual(['06', '05', 'PM']); // 24-hour in, the 12-hour segments the field shows
    expect(after[2]?.segments.map((s) => s.value)).toEqual(['12', '01', '2026', '18', '05']);

    // A new driver on the same spec starts clean: the spec itself was never mutated.
    expect((await new FixtureDriver(spec()).snapshot()).dateFields?.[0]?.segments.map((s) => s.value)).toEqual(['', '', '']);
  });

  it('setDateField rejects a value that does not fit the field and a field the state lacks', async () => {
    const d = new FixtureDriver(spec());
    const [date, time] = (await d.snapshot()).dateFields!;
    await expect(d.setDateField(date!, '2026-13-01')).rejects.toThrow('not a real date');
    await expect(d.setDateField(date!, '18:00')).rejects.toThrow('YYYY-MM-DD');
    await expect(d.setDateField(time!, '2026-12-01')).rejects.toThrow('HH:MM');
    await expect(d.setDateField({ name: 'Nope', kind: 'date', region: [], segments: [] }, '2026-12-01')).rejects.toThrow('no date field');
  });

  it('dateSegmentValues converts midnight and noon to the 12-hour segments', () => {
    const f = dateField('time', ['hour', 'minute', 'ampm']);
    expect(dateSegmentValues(f, '00:00')).toEqual({ hour: '12', minute: '00', ampm: 'AM' });
    expect(dateSegmentValues(f, '12:30')).toEqual({ hour: '12', minute: '30', ampm: 'PM' });
    expect(dateSegmentValues(dateField('time', ['hour', 'minute']), '12:30')).toEqual({ hour: '12', minute: '30' });
  });

  it('records blockRoutes', async () => {
    const d = new FixtureDriver(spec());
    expect(await d.blockRoutes(['**/billing/**'])).toEqual({ applied: true });
    expect(d.blockedRouteCalls).toEqual([['**/billing/**']]);
  });
});
