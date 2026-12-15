import { describe, it, expect } from 'vitest';
import vm from 'node:vm';
import { layoutProbeScript, readLayoutFacts } from './layout-probe.js';
import { AgentBrowserDriver } from './agent-browser-driver.js';
import type { CliRunner } from './cli.js';

// The page program, run in node against a hand-made DOM (no layout engine: boxes are given). The real thing is checked in Chrome by layout.integration.test.ts.

/** A text node with the line boxes the page would give it, or an element child (hidden ones are skipped by the program). */
interface FakeText { text: string; rects?: Array<{ top: number; bottom: number; width: number; height: number }> }
interface FakeEl {
  tagName: string;
  attrs: Record<string, string>;
  /** What the element holds, in order. A string is one unwrapped text node. */
  kids: Array<string | FakeText | FakeEl>;
  box: { left: number; top: number; width: number; height: number };
  labels?: FakeEl[];
  hidden?: boolean;
  style?: Record<string, string | number>;
  parent?: FakeEl;
}

const fake = (tag: string, attrs: Record<string, string>, kids: FakeEl['kids'], box: FakeEl['box'], over: Partial<FakeEl> = {}): FakeEl => ({ tagName: tag.toUpperCase(), attrs, kids, box, ...over });
const line = (top: number): { top: number; bottom: number; width: number; height: number } => ({ top, bottom: top + 20, width: 60, height: 20 });

function matches(el: FakeEl, part: string): boolean {
  const m = /^(\w*)(?:\[(\w+)(?:=("?)([^\]"]*)\3)?\])?(:not\(\[type\]\))?$/.exec(part.trim());
  if (!m) return false;
  const [, tag, attr, , val, notType] = m;
  if (tag && el.tagName.toLowerCase() !== tag) return false;
  if (attr && (el.attrs[attr] === undefined || (val !== undefined && val !== '' && el.attrs[attr] !== val))) return false;
  if (notType && el.attrs['type'] !== undefined) return false;
  return true;
}

function run(els: FakeEl[], targets: Array<{ role: string; name?: string; ordinal: number }>, scrollY = 1000): unknown {
  const all: FakeEl[] = [];
  const link = (e: FakeEl, parent?: FakeEl): void => { if (parent) e.parent = parent; all.push(e); for (const k of e.kids) if (typeof k !== 'string' && 'tagName' in k) link(k, e); };
  els.forEach((e) => link(e));
  const nodes = new Map<FakeEl, unknown>();
  const wrap = (e: FakeEl): unknown => {
    if (nodes.has(e)) return nodes.get(e);
    const n: Record<string, unknown> = {
      nodeType: 1, tagName: e.tagName, value: e.attrs['value'], labels: (e.labels ?? []).map(wrap), scrollHeight: 0, clientHeight: 0,
      getAttribute: (a: string) => e.attrs[a] ?? null,
      closest: () => (e.hidden ? {} : null),
      getClientRects: () => [{}],
      getBoundingClientRect: () => ({ ...e.box }),
    };
    Object.defineProperty(n, 'parentElement', { get: () => (e.parent ? wrap(e.parent) : null) });
    Object.defineProperty(n, 'childNodes', { get: () => e.kids.map((k) => (typeof k === 'string' ? { nodeType: 3, textContent: k, __rects: [] } : 'tagName' in k ? wrap(k) : { nodeType: 3, textContent: k.text, __rects: k.rects ?? [] })) });
    nodes.set(e, n);
    return n;
  };
  const document = {
    querySelectorAll: (sel: string) => all.filter((e) => sel.split(',').some((p) => matches(e, p))).map(wrap),
    getElementById: () => null,
    createRange: () => {
      let target: { __rects?: unknown[] } = {};
      return { selectNodeContents: (n: typeof target) => { target = n; }, getClientRects: () => target.__rects ?? [] };
    },
  };
  const styleOf = (n: { getAttribute(a: string): string | null }): Record<string, string | number> => {
    const e = all.find((x) => wrap(x) === n);
    return { display: e?.hidden ? 'none' : 'block', visibility: 'visible', position: 'static', overflowY: 'visible', lineHeight: '20px', fontSize: '16px', paddingTop: '0', paddingBottom: '0', borderTopWidth: '0', borderBottomWidth: '0', ...(e?.style ?? {}) };
  };
  const ctx = { document, window: { scrollX: 0, scrollY }, getComputedStyle: styleOf };
  return vm.runInNewContext(layoutProbeScript(targets), ctx);
}

const DOM = [
  fake('h1', {}, ['Studies'], { left: 20, top: 20, width: 200, height: 30 }),
  fake('button', {}, [{ text: 'New study', rects: [line(105), line(130)] }], { left: 20, top: 100, width: 80, height: 70 }),
  fake('input', { type: 'search', placeholder: 'Search studies' }, [], { left: 20, top: 190, width: 300, height: 38 }),
  fake('button', { 'aria-label': 'Row menu' }, [], { left: 300, top: 300, width: 32, height: 32 }),
  fake('button', {}, ['Row menu'], { left: 300, top: 400, width: 32, height: 32 }),
  fake('a', { href: '/x' }, ['Hidden'], { left: 0, top: 0, width: 10, height: 10 }, { hidden: true }),
  fake('a', { href: '/y' }, [{ text: 'Chapter 3-4', rects: [line(500)] }], { left: 20, top: 500, width: 300, height: 60 }),
];

describe('the layout probe page program', () => {
  it('ties each target to its element by role and name, adds the scroll and counts wrapped lines', () => {
    const out = run(DOM, [{ role: 'button', name: 'New study', ordinal: 0 }, { role: 'searchbox', name: 'Search studies', ordinal: 0 }, { role: 'link', name: 'Chapter 3-4', ordinal: 0 }]);
    expect(out).toEqual([
      { found: true, box: { x: 20, y: 1100, width: 80, height: 70 }, lines: 2 },
      { found: true, box: { x: 20, y: 1190, width: 300, height: 38 }, lines: 1 },
      { found: true, box: { x: 20, y: 1500, width: 300, height: 60 }, lines: 1 },
    ]);
  });

  it('lines come from each text node, so a label in a span beside an icon counts its wrapped lines', () => {
    // <button style="display:inline-flex"><svg/><span>New study</span></button>: the span's text wraps to two lines; the svg is not text.
    const flex = fake('button', {}, [fake('svg', {}, [], { left: 24, top: 112, width: 14, height: 14 }), fake('span', {}, [{ text: 'New study', rects: [line(105), line(130)] }], { left: 40, top: 105, width: 50, height: 45 })], { left: 20, top: 100, width: 80, height: 60 });
    const out = run([flex], [{ role: 'button', name: 'New study', ordinal: 0 }]) as Array<{ lines: number }>;
    expect(out[0]!.lines).toBe(2);
    // two text nodes on one line (a label and a count) are one line
    const one = fake('button', {}, [{ text: 'New', rects: [line(105)] }, fake('span', {}, [{ text: 'study', rects: [line(106)] }], { left: 0, top: 0, width: 1, height: 1 })], { left: 20, top: 100, width: 80, height: 30 });
    expect((run([one], [{ role: 'button', name: 'New study', ordinal: 0 }]) as Array<{ lines: number }>)[0]!.lines).toBe(1);
  });

  it('takes the n-th of the same role and name, and an aria-label is a name', () => {
    const out = run(DOM, [{ role: 'button', name: 'Row menu', ordinal: 0 }, { role: 'button', name: 'Row menu', ordinal: 1 }, { role: 'button', name: 'Row menu', ordinal: 2 }]) as Array<{ found: boolean; box?: { y: number } }>;
    expect(out.map((o) => o.found)).toEqual([true, true, false]);
    expect(out[0]!.box!.y).toBe(1300);
    expect(out[1]!.box!.y).toBe(1400);
  });

  it('skips hidden elements and says found: false for a name the page does not have', () => {
    expect(run(DOM, [{ role: 'link', name: 'Hidden', ordinal: 0 }, { role: 'button', name: 'Nope', ordinal: 0 }])).toEqual([{ found: false }, { found: false }]);
  });

  it('a name the page spells with other case or spaces still ties', () => {
    const out = run(DOM, [{ role: 'button', name: 'new   STUDY', ordinal: 0 }]) as Array<{ found: boolean }>;
    expect(out[0]!.found).toBe(true);
  });

  it('aria-hidden text is not part of a name, and a near name never ties (found: false, not another element)', () => {
    const dom = [
      fake('a', { href: '#a' }, ['Already read'], { left: 0, top: 0, width: 50, height: 20 }),
      fake('a', { href: '#r' }, [fake('span', { 'aria-hidden': 'true' }, ['\u{1F4D6}'], { left: 0, top: 30, width: 10, height: 10 }), ' Read'], { left: 0, top: 30, width: 50, height: 20 }),
    ];
    const out = run(dom, [{ role: 'link', name: 'Read', ordinal: 0 }, { role: 'link', name: 'Rea', ordinal: 0 }]) as Array<{ found: boolean; box?: { y: number } }>;
    expect(out[0]).toMatchObject({ found: true, box: { y: 1030 } }); // the "Read" link, not "Already read"
    expect(out[1]).toEqual({ found: false });
  });

  it('an element with another explicit role is not in the pool', () => {
    const dom = [fake('button', { role: 'tab' }, ['Studies'], { left: 0, top: 0, width: 10, height: 10 }), fake('button', {}, ['Studies'], { left: 0, top: 50, width: 10, height: 10 })];
    const out = run(dom, [{ role: 'button', name: 'Studies', ordinal: 0 }, { role: 'tab', name: 'Studies', ordinal: 0 }]) as Array<{ box?: { y: number } }>;
    expect(out[0]!.box!.y).toBe(1050);
    expect(out[1]!.box!.y).toBe(1000);
  });

  it('a fixed or sticky element is marked unstable; its size is still given', () => {
    const header = fake('button', {}, ['Search'], { left: 0, top: 0, width: 80, height: 40 }, { style: { position: 'sticky' } });
    const out = run([header], [{ role: 'button', name: 'Search', ordinal: 0 }]) as Array<{ found: boolean; unstable?: string; box: { width: number } }>;
    expect(out[0]).toMatchObject({ found: true, unstable: expect.stringContaining('fixed or sticky'), box: { width: 80 } });
  });
});

describe('readLayoutFacts', () => {
  it('maps the answer to one fact per target, and drops what is not a finite box', () => {
    expect(readLayoutFacts([{ found: true, box: { x: 1, y: 2, width: 3, height: 4 }, lines: 2 }, { found: false }, { found: true, box: { x: 'a' } }], 3)).toEqual([
      { found: true, box: { x: 1, y: 2, width: 3, height: 4 }, lines: 2 }, { found: false }, { found: false },
    ]);
  });
  it('throws on a shape it does not know', () => {
    expect(() => readLayoutFacts({ result: 1 }, 1)).toThrow('unrecognised layout probe answer');
    expect(() => readLayoutFacts([], 2)).toThrow('unrecognised layout probe answer');
  });
});

describe('AgentBrowserDriver.layoutFacts', () => {
  it('is ONE eval for all targets, and no eval for none', async () => {
    const calls: string[][] = [];
    const cli: CliRunner = { run: async <T,>(args: string[]) => { calls.push(args); return { result: [{ found: true, box: { x: 0, y: 0, width: 5, height: 6 }, lines: 1 }, { found: false }] } as T; } };
    const driver = new AgentBrowserDriver({ cli });
    const facts = await driver.layoutFacts([{ role: 'button', name: 'A', ordinal: 0 }, { role: 'link', name: 'B', ordinal: 0 }]);
    expect(facts).toEqual([{ found: true, box: { x: 0, y: 0, width: 5, height: 6 }, lines: 1 }, { found: false }]);
    expect(calls).toHaveLength(1);
    expect(calls[0]![0]).toBe('eval');
    expect(await driver.layoutFacts([])).toEqual([]);
    expect(calls).toHaveLength(1);
  });
});
