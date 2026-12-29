import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { coveredBy, lonelyDialogs, parseSnapshot, snapshotSig, type AgentSnapshotData } from './snapshot.js';
import { structuralSignature } from '../../abstraction/structural-sig.js';

// Real `agent-browser@0.27.0 snapshot -c|-i --json` data from test/fixtures/unique-targets/pricing.html and an
// edge page (unnamed landmarks, escaped quotes, an iframe); only `origin` was replaced.
const load = (name: string): AgentSnapshotData => JSON.parse(readFileSync(new URL(`./fixtures/${name}.json`, import.meta.url), 'utf8')) as AgentSnapshotData;

const RAW: AgentSnapshotData = {
  origin: 'file:///p',
  refs: { e1: { name: 'Hello', role: 'heading' }, e2: { name: 'Sign in', role: 'button' } },
  snapshot: '- heading "Hello" [level=1, ref=e1]\n- button "Sign in" [ref=e2]',
};

describe('parseSnapshot', () => {
  it('maps refs to @-prefixed elements in key order', () => {
    const snap = parseSnapshot(RAW, 'file:///p');
    expect(snap.url).toBe('file:///p');
    expect(snap.elements).toEqual([
      { ref: '@e1', role: 'heading', name: 'Hello', region: [] },
      { ref: '@e2', role: 'button', name: 'Sign in', region: [] },
    ]);
  });

  it('omits name when absent (exactOptionalPropertyTypes-safe)', () => {
    const snap = parseSnapshot({ origin: '/p', refs: { e1: { role: 'generic' } }, snapshot: 'x' }, '/p');
    expect(snap.elements[0]).toEqual({ ref: '@e1', role: 'generic' });
    expect('name' in snap.elements[0]!).toBe(false);
  });

  it('computes a stable sig from the interactive elements', () => {
    expect(snapshotSig([{ role: 'link', name: 'a' }])).toBe(snapshotSig([{ role: 'link', name: 'a' }]));
    expect(snapshotSig([{ role: 'link', name: 'a' }])).not.toBe(snapshotSig([{ role: 'link', name: 'b' }]));
    expect(parseSnapshot(RAW, '/p').sig.startsWith('ab:')).toBe(true);
  });
});

describe('parseSnapshot regions (real snapshot -c)', () => {
  const pricing = parseSnapshot(load('snapshot-pricing-c'), 'file:///fixture/pricing.html');
  const byRef = (ref: string) => pricing.elements.find((e) => e.ref === ref)!;

  it('gives each element its landmark chain, outermost first', () => {
    expect(byRef('@e6').region).toEqual([{ role: 'banner' }, { role: 'navigation', name: 'Main' }]);
    expect(byRef('@e5').region).toEqual([{ role: 'contentinfo' }]);
    expect(byRef('@e4').region).toEqual([{ role: 'complementary' }]);
    expect(byRef('@e8').region).toEqual([{ role: 'main' }, { role: 'region', name: 'Plans' }]);
    expect(byRef('@e11').region).toEqual([{ role: 'main' }, { role: 'form', name: 'Contact' }]);
  });

  it('does not count an element as its own landmark', () => {
    expect(byRef('@e1')).toMatchObject({ role: 'navigation', region: [{ role: 'banner' }] });
    expect(byRef('@e3')).toMatchObject({ role: 'region', region: [{ role: 'main' }] });
  });

  it('emits elements in document order, not refs-map order', () => {
    expect(pricing.elements.map((e) => e.ref)).toEqual(['@e1', '@e6', '@e7', '@e2', '@e3', '@e8', '@e9', '@e11', '@e10', '@e4', '@e5']);
  });

  it('keeps the structural signature of the interactive-only snapshot', () => {
    const interactive = parseSnapshot(load('snapshot-pricing-i'), 'file:///fixture/pricing.html');
    const strip = (s: typeof pricing) => ({ ...s, elements: [...s.elements].sort((a, b) => a.ref.localeCompare(b.ref)).map(({ ref, role, name }) => ({ ref, role, ...(name !== undefined ? { name } : {}) })) });
    expect(structuralSignature(strip(pricing))).toBe(structuralSignature(strip(interactive)));
  });

  it('handles unnamed landmarks, escaped quotes and an iframe', () => {
    const edge = parseSnapshot(load('snapshot-edge-c'), 'file:///fixture/edge.html');
    const at = (name: string) => edge.elements.filter((e) => e.name === name);
    expect(at('Home')[0]!.region).toEqual([{ role: 'navigation' }]);
    expect(at('Find "it"')[0]!.region).toEqual([{ role: 'search' }]);
    expect(at('Back')[0]!.region).toEqual([]); // an article header is not a banner
    expect(at('Edit').map((e) => e.region)).toEqual([[], []]);
    expect(at('Terms')[0]!.region).toEqual([{ role: 'contentinfo' }, { role: 'navigation', name: 'Footer links' }]);
    expect(at('Inside')[0]!.region).toEqual([{ role: 'iframe' }, { role: 'main' }]);
    expect(edge.elements.at(-1)).toMatchObject({ role: 'generic' });
  });

  it('puts a ref the tree does not mention last with no region', () => {
    const raw: AgentSnapshotData = { origin: '/p', refs: { e1: { role: 'link', name: 'A' }, e2: { role: 'link', name: 'B' } }, snapshot: '- banner\n  - link "B" [ref=e2]' };
    const snap = parseSnapshot(raw, '/p');
    expect(snap.elements).toEqual([{ ref: '@e2', role: 'link', name: 'B', region: [{ role: 'banner' }] }, { ref: '@e1', role: 'link', name: 'A' }]);
  });

  it('never throws on unparseable text: every region is undefined', () => {
    const raw: AgentSnapshotData = { origin: '/p', refs: { e1: { role: 'link', name: 'A' }, e2: { role: 'button', name: 'B' } }, snapshot: '<<not a tree>>\n\u0000 ??' };
    const snap = parseSnapshot(raw, '/p');
    expect(snap.elements).toEqual([{ ref: '@e1', role: 'link', name: 'A' }, { ref: '@e2', role: 'button', name: 'B' }]);
  });
});

describe('snapshot sig ignores non-interactive text', () => {
  const withText = (text: string): AgentSnapshotData => ({
    origin: '/p',
    refs: { e1: { role: 'link', name: 'Home' }, e2: { role: 'button', name: 'Go' } },
    snapshot: `- banner\n  - link "Home" [ref=e1]\n- main\n  - paragraph\n    - StaticText "${text}"\n  - button "Go" [ref=e2]`,
  });

  it('two -c snapshots that differ only in a StaticText line have the same sig', () => {
    expect(parseSnapshot(withText('ticks: 41'), '/p').sig).toBe(parseSnapshot(withText('ticks: 42'), '/p').sig);
  });

  it('adding, renaming or re-roling an interactive element changes it', () => {
    const base = parseSnapshot(withText('x'), '/p').sig;
    const added = { ...withText('x'), refs: { ...withText('x').refs, e3: { role: 'link', name: 'New' } } };
    const renamed = { ...withText('x'), refs: { e1: { role: 'link', name: 'Homes' }, e2: { role: 'button', name: 'Go' } } };
    expect(parseSnapshot(added, '/p').sig).not.toBe(base);
    expect(parseSnapshot(renamed, '/p').sig).not.toBe(base);
  });
});

// Real plain `snapshot --json` data (agent-browser 0.27.0, Chrome, iPhone 15 emulation) from
// test/fixtures/live-authoring/form.html and misc.html; only `origin` was replaced.
describe('parseSnapshot live-authoring extension (real plain snapshot)', () => {
  const empty = parseSnapshot(load('snapshot-live-form-empty'), 'file:///fixture/form.html');
  const filled = parseSnapshot(load('snapshot-live-form-filled'), 'file:///fixture/form.html');
  const dialog = parseSnapshot(load('snapshot-live-form-dialog'), 'file:///fixture/form.html');
  const misc = parseSnapshot(load('snapshot-live-misc'), 'file:///fixture/misc.html');
  const byName = (snap: typeof filled, role: string, name: string) => snap.elements.find((e) => e.role === role && e.name === name)!;

  it('parseSnapshot returns StaticText lines with their region', () => {
    expect(filled.text).toEqual([
      { text: 'Oops! That date/time overlaps another meeting.', region: [{ role: 'main' }] },
      { text: 'Last saved: never', region: [{ role: 'main' }] },
    ]);
    // The compact tree (-c) would have dropped both lines; a dialog's text carries the dialog as its region.
    expect(dialog.text).toEqual([{ text: 'Are you sure?', region: [{ role: 'dialog', name: 'Confirm plan' }] }]);
    expect(empty.text).toEqual([{ text: 'Last saved: never', region: [{ role: 'main' }] }]);
  });

  it('keeps one line per block, drops echoes of a name or a value, and skips separators', () => {
    const lines = misc.text!.map((t) => t.text);
    expect(lines).toContain('Mixed bold and plain text.'); // inline <strong> joins its sentence
    expect(lines).toContain('First item');
    expect(lines).toContain('Second item'); // the link is its own element, not text
    expect(lines.filter((l) => l === 'Size')).toHaveLength(1); // a fieldset's legend: the group it names is no element, so the text is said here
    expect(lines).not.toContain('Password'); // label text repeats the field's name
    expect(lines.join('\n')).not.toMatch(/line one|•/); // a textarea's value echo and the list bullet
    expect(lines.some((l) => l === '/' || l === ':')).toBe(false); // date field separators
    expect(lines).toContain('Heads up: saved "twice"'); // JSON escapes are undone
  });

  it('parseSnapshot reads field values after the colon', () => {
    expect(byName(filled, 'textbox', 'Title').value).toBe('Chapter "3": 4'); // a colon and quotes inside the value
    expect(byName(misc, 'textbox', 'Notes').value).toBe('line one\nline two'); // a continuation line
    expect(byName(filled, 'combobox', 'Cadence').value).toBe('Weekly');
    expect(byName(empty, 'textbox', 'Title').value).toBeUndefined();
    expect(byName(misc, 'textbox', 'Password').value).toBe('[hidden]'); // a secret-named field is never echoed
  });

  it('parseSnapshot lists select options with the selected one', () => {
    expect(byName(filled, 'combobox', 'Cadence').options).toEqual([
      { label: 'Weekly', selected: true },
      { label: 'Biweekly', selected: false },
    ]);
    expect(byName(misc, 'listbox', 'Groups').options).toEqual([
      { label: 'Alpha', selected: true },
      { label: 'Beta', selected: false },
      { label: 'Gamma', selected: true },
    ]);
    expect(byName(filled, 'button', 'Save').options).toBeUndefined();
  });

  it("parseSnapshot finds a Date group's segments without a group ref", () => {
    expect(empty.dateFields!.map((f) => [f.name, f.kind, f.segments.map((s) => s.unit)])).toEqual([
      ['Date', 'date', ['month', 'day', 'year']],
      ['Starts', 'datetime', ['month', 'day', 'year', 'hour', 'minute', 'ampm']],
      ['Time', 'time', ['hour', 'minute', 'ampm']],
    ]);
    // Empty segments show `0` in the tree; they read as ''.
    expect(empty.dateFields!.flatMap((f) => f.segments.map((s) => s.value)).every((v) => v === '')).toBe(true);
    // Filled: padded like dateSegmentValues, AM/PM as AM or PM (the tree shows 1 or 2), and refs are the segments' own.
    const starts = filled.dateFields!.find((f) => f.name === 'Starts')!;
    expect(starts.segments).toEqual([
      { ref: '@e18', unit: 'month', value: '07' },
      { ref: '@e19', unit: 'day', value: '15' },
      { ref: '@e20', unit: 'year', value: '2027' },
      { ref: '@e21', unit: 'hour', value: '06' },
      { ref: '@e22', unit: 'minute', value: '05' },
      { ref: '@e23', unit: 'ampm', value: 'PM' },
    ]);
    expect(starts.region).toEqual([{ role: 'main' }, { role: 'form', name: 'Meeting' }]);
    expect(filled.dateFields!.find((f) => f.name === 'Date')!.segments.map((s) => s.value)).toEqual(['12', '01', '2026']);
    // The segments are also plain elements, with the same value.
    expect(filled.elements.find((e) => e.ref === '@e16')!.value).toBe('01');
    expect(empty.elements.find((e) => e.ref === '@e16')!.value).toBeUndefined();
  });

  it('a complete field can hold a real zero minute, an incomplete one cannot', () => {
    const raw: AgentSnapshotData = {
      origin: '/p',
      refs: { e1: { role: 'spinbutton', name: 'Hours Hours' }, e2: { role: 'spinbutton', name: 'Minutes Minutes' }, e3: { role: 'spinbutton', name: 'AM/PM AM/PM' } },
      snapshot: ['- InputTime "Time": 12:00', '  - spinbutton "Hours Hours" [ref=e1]: 12', '  - spinbutton "Minutes Minutes" [ref=e2]: 0', '  - spinbutton "AM/PM AM/PM" [ref=e3]: 2'].join('\n'),
    };
    expect(parseSnapshot(raw, '/p').dateFields![0]!.segments.map((s) => s.value)).toEqual(['12', '00', 'PM']);
    const partial = { ...raw, snapshot: raw.snapshot.replace('"Time": 12:00', '"Time"') };
    expect(parseSnapshot(partial, '/p').dateFields![0]!.segments.map((s) => s.value)).toEqual(['12', '', 'PM']);
  });

  it('parseSnapshot reads disabled, checked and expanded states', () => {
    expect(byName(filled, 'button', 'Save').states).toEqual(['disabled']);
    expect(byName(filled, 'checkbox', 'Remind me').states).toEqual(['checked']);
    expect(byName(empty, 'checkbox', 'Remind me').states).toEqual(['unchecked']);
    expect(byName(filled, 'button', 'More options').states).toEqual(['expanded']);
    expect(byName(empty, 'button', 'More options').states).toEqual(['collapsed']);
    expect(byName(filled, 'option', 'Weekly').states).toEqual(['selected']);
    expect(byName(misc, 'switch', 'Notifications').states).toEqual(['checked']);
    expect(byName(misc, 'radio', 'Large').states).toEqual(['unchecked']);
    expect(byName(filled, 'heading', 'Plan a meeting').states).toBeUndefined(); // [level=1] is not a state
  });

  it('parseSnapshot lists open dialogs', () => {
    expect(dialog.dialogs).toEqual([{ role: 'dialog', name: 'Confirm plan' }]);
    expect(misc.dialogs).toEqual([{ role: 'alertdialog', name: 'Warning' }]);
    expect(filled.dialogs).toEqual([]);
    expect(dialog.elements).toEqual([{ ref: '@e1', role: 'button', name: 'Close dialog', region: [{ role: 'dialog', name: 'Confirm plan' }] }]);
  });

  it('leaves the extended fields undefined when the tree cannot be parsed', () => {
    const snap = parseSnapshot({ origin: '/p', refs: { e1: { role: 'link', name: 'A' } }, snapshot: '<<not a tree>>' }, '/p');
    expect(snap.text).toBeUndefined();
    expect(snap.dialogs).toBeUndefined();
    expect(snap.dateFields).toBeUndefined();
  });
});

describe('the structural signature does not move', () => {
  // Pinned from the parser before the live-authoring extension: each hash is of role and name only, in document order.
  const PINNED: Record<string, { sig: string; refs: string }> = {
    'snapshot-pricing-c': { sig: 'ab:26b47087b72648186c14d8fcb3a8642f83733e7c', refs: '@e1,@e6,@e7,@e2,@e3,@e8,@e9,@e11,@e10,@e4,@e5' },
    'snapshot-pricing-i': { sig: 'ab:26b47087b72648186c14d8fcb3a8642f83733e7c', refs: '@e1,@e6,@e7,@e2,@e3,@e8,@e9,@e11,@e10,@e4,@e5' },
    'snapshot-edge-c': { sig: 'ab:23a65d87520db8b16a1bd9c1cb5fe2cd404aebb1', refs: '@e3,@e6,@e4,@e7,@e8,@e5,@e9,@e1,@e10,@e2' },
  };

  it('extended parse leaves snapshotSig unchanged on every existing fixture', () => {
    for (const [name, want] of Object.entries(PINNED)) {
      const snap = parseSnapshot(load(name), 'file:///fixture/x.html');
      expect(snap.sig, name).toBe(want.sig);
      expect(snap.elements.map((e) => e.ref).join(','), name).toBe(want.refs);
    }
  });

  it('adding values, options, states, text, dialogs and date fields changes neither sig nor structuralSignature', () => {
    for (const name of ['snapshot-live-form-empty', 'snapshot-live-form-filled', 'snapshot-live-misc']) {
      const snap = parseSnapshot(load(name), 'file:///fixture/x.html');
      const bare = snap.elements.map(({ ref, role, name: n }) => ({ ref, role, ...(n !== undefined ? { name: n } : {}) }));
      expect(snap.sig, name).toBe(snapshotSig(bare));
      expect(structuralSignature(snap), name).toBe(structuralSignature({ url: snap.url, sig: snap.sig, elements: bare }));
    }
  });

  it('the plain and the compact snapshot of one page share a refs map, so they share a sig', () => {
    // pricing: both forms were captured from the same page (see the fixtures), and the sig comes from the refs map.
    expect(parseSnapshot(load('snapshot-pricing-c'), 'file:///x').sig).toBe(parseSnapshot(load('snapshot-pricing-i'), 'file:///x').sig);
  });

  it('a value change alone leaves the sig where it was', () => {
    const a = parseSnapshot(load('snapshot-live-form-empty'), 'file:///x');
    const b = parseSnapshot({ ...load('snapshot-live-form-empty'), snapshot: load('snapshot-live-form-empty').snapshot.replace('Weekly\n', 'Biweekly\n') }, 'file:///x');
    expect(a.sig).toBe(b.sig);
  });
});

describe('lines of agent-browser 0.45.1', () => {
  const of = (line: string) => parseSnapshot({ origin: 'http://x.test/', refs: { e5: { role: 'textbox', name: 'Qty' } }, snapshot: `- main\n  ${line}` }, 'http://x.test/').elements[0]!;
  it('a hint, whatever is in it, costs a control neither its value, its states nor its region', () => {
    for (const hint of ['', ' hint="in:Apple"', String.raw` hint="in:a \"b\": [c] \u{301}"`, ' clickable [cursor:pointer, onclick]', ' hint="x" focusable [tabindex]']) {
      expect(of(`- textbox "Qty" [disabled, ref=e5]${hint}: 7: [a] hint="b"`), hint).toEqual({ ref: '@e5', role: 'textbox', name: 'Qty', region: [{ role: 'main' }], value: '7: [a] hint="b"', states: ['disabled'] });
    }
  });
  it('something a later version adds costs it only the value', () => {
    expect(of('- textbox "Qty" [disabled, ref=e5] new=<thing>: 7')).toMatchObject({ region: [{ role: 'main' }], states: ['disabled'] });
  });
  it('knows a dialog alone, of the page or of a frame', () => {
    expect(lonelyDialogs('- dialog "A"\n  - button "B" [ref=e1]')).toBe(1);
    expect(lonelyDialogs('- main\n- Iframe [ref=e1]\n  - alertdialog "A"\n- Iframe [ref=e2]\n  - dialog "B"')).toBe(2);
    for (const t of ['', '- main\n- dialog "A"', '- main\n  - dialog "A"']) expect(lonelyDialogs(t), t).toBe(0);
  });
  it('only a modal box covers a page', () => {
    expect(coveredBy(0, 0, undefined)).toBeUndefined();
    for (const none of ['none', undefined]) expect(coveredBy(1, 1, none)).toBeUndefined();
    expect([coveredBy(1, 0, undefined), coveredBy(2, 1, 'none'), coveredBy(2, 1, 'aria')]).toEqual(['read', 'read', 'read']);
    expect([coveredBy(1, 1, 'native'), coveredBy(1, 1, 'aria'), coveredBy(2, 1, 'native')]).toEqual(['unread', 'unread', 'unread']);
  });
});
