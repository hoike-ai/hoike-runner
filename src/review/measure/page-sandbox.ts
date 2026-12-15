import vm from 'node:vm';

// A tiny fake page for running the bundle's in-page JavaScript under Node's `vm`, with no browser. It answers only what the code asks of a page that has a few
// elements: enough to prove the glue, the error handling and a few checks on known boxes. What a real browser does with real layout is the integration test's
// job (`bundle.integration.test.ts`, opt-in), not this one's. Nothing here is used by production code.

export interface FakeBox {
  left: number;
  top: number;
  width: number;
  height: number;
}

export interface FakeElement {
  tagName: string;
  attrs?: Record<string, string>;
  box: FakeBox;
  text?: string;
  style?: Record<string, string>;
  parent?: FakeElement;
  children?: FakeElement[];
  disabled?: boolean;
  labels?: Array<{ innerText: string }>;
  value?: string;
}

export interface FakePage {
  title?: string;
  width?: number;
  height?: number;
  docHeight?: number;
  ua?: string;
  touch?: boolean;
  nodes?: number;
  viewportMeta?: string;
  /** Elements the actionable selector finds, and the input selector finds. */
  actionables?: FakeElement[];
  inputs?: FakeElement[];
  axe?: {
    violations?: unknown[];
    incomplete?: unknown[];
    passes?: unknown[];
    failWith?: string;
    /** How many rules axe-core knows for the tags (two of them are colour-contrast and target-size). Default 8. */
    rules?: number;
    /** How long each stage takes, by its rule (`color-contrast`, `target-size`) or `rules` for the tag runs; a number is every stage. A real timer, so the in-page deadline sees it. */
    delayMs?: number | Record<string, number>;
    /** A stage that never answers (and leaves axe-core running in the page, as the real one does when it is given up on). */
    hang?: string;
    /** axe-core is already running when the bundle starts (an earlier capture's run that was given up on). */
    running?: boolean;
    /**
     * The page's clock (`performance.now`) is a virtual one that only `delayMs` moves: a stage "takes" its delay at once, without a timer, so what
     * the bundle estimates and what is left of its box do not depend on how busy the machine is. The in-page deadline timer is real and never fires.
     */
    virtualTime?: boolean;
  };
  /** Where the page is scrolled to when the program starts (`window.scrollTo` moves it). */
  scrollY?: number;
  /** The text of the page body, for the bot check's text signal. */
  bodyText?: string;
  /** Each call of getComputedStyle takes this long (a busy wait), to make a slow page for the in-page deadlines. */
  slowStyleMs?: number;
  /** Each measurement of an element's box takes this long. */
  slowBoxMs?: number;
  vitals?: unknown;
  busy?: unknown;
  /** Selectors that throw, to test one check failing without stopping the rest. */
  throwOn?: string[];
}

const DEFAULT_STYLE: Record<string, string> = {
  display: 'block', visibility: 'visible', opacity: '1', position: 'static', overflowX: 'visible', overflowY: 'visible', fontSize: '16px', fontWeight: '400', fontStyle: 'normal',
  fontFamily: 'Inter, sans-serif', color: 'rgb(20, 20, 20)', backgroundColor: 'rgba(0, 0, 0, 0)', borderTopWidth: '0px', borderBottomWidth: '0px', borderLeftWidth: '0px', borderRightWidth: '0px',
  borderTopStyle: 'none', borderBottomStyle: 'none', borderTopColor: 'rgb(0,0,0)', borderBottomColor: 'rgb(0,0,0)', boxShadow: 'none', textTransform: 'none', textOverflow: 'clip', paddingLeft: '0px', paddingRight: '0px',
};

function wrap(el: FakeElement, slowBoxMs = 0): Record<string, unknown> {
  const style = { ...DEFAULT_STYLE, ...(el.style ?? {}) };
  const obj: Record<string, unknown> = {
    nodeType: 1,
    tagName: el.tagName.toUpperCase(),
    id: el.attrs?.['id'] ?? '',
    disabled: el.disabled === true,
    value: el.value ?? '',
    labels: el.labels ?? [],
    innerText: el.text ?? '',
    textContent: el.text ?? '',
    clientWidth: el.box.width,
    scrollWidth: el.box.width,
    clientHeight: el.box.height,
    scrollHeight: el.box.height,
    children: (el.children ?? []).map(wrap),
    parentElement: el.parent !== undefined ? wrap(el.parent) : null,
    previousElementSibling: null,
    getAttribute: (n: string) => el.attrs?.[n] ?? null,
    hasAttribute: (n: string) => el.attrs !== undefined && n in el.attrs,
    getBoundingClientRect: () => (slowBoxMs > 0 && spinFor(slowBoxMs), { left: el.box.left, top: el.box.top, width: el.box.width, height: el.box.height, right: el.box.left + el.box.width, bottom: el.box.top + el.box.height }),
    checkVisibility: () => true,
    querySelector: () => null,
    querySelectorAll: () => [],
    closest: () => null,
    __style: style,
  };
  return obj;
}

export interface AxeCall {
  /** `rules` for a tag run (every other rule is switched off by the rule options), else the one rule it was limited to. */
  stage: string;
  type: string | undefined;
  disabled: string[];
}

function spinFor(ms: number): void {
  const end = Date.now() + ms;
  while (Date.now() < end) { /* a slow page */ }
}

export interface Sandbox {
  run(program: string): Promise<unknown>;
  window: Record<string, unknown>;
  /** The axe-core runs that were started, in order. */
  axeCalls: AxeCall[];
}

export function makeSandbox(page: FakePage = {}): Sandbox {
  const t0 = Date.now();
  const width = page.width ?? 390;
  const height = page.height ?? 844;
  const actionables = (page.actionables ?? []).map((e) => wrap(e, page.slowBoxMs));
  const inputs = (page.inputs ?? []).map((e) => wrap(e, page.slowBoxMs));
  const styleOf = new Map<unknown, Record<string, string>>();
  for (const w of [...actionables, ...inputs]) styleOf.set(w, w['__style'] as Record<string, string>);
  const meta = page.viewportMeta !== undefined ? { getAttribute: (n: string) => (n === 'content' ? page.viewportMeta : null) } : null;
  const doc: Record<string, unknown> = {
    title: page.title ?? 'A page',
    baseURI: 'http://localhost/',
    documentElement: { clientWidth: width, scrollWidth: width, scrollHeight: page.docHeight ?? height, getAttribute: () => 'en' },
    body: { scrollHeight: page.docHeight ?? height, innerText: page.bodyText ?? '', children: [], querySelectorAll: () => [] },
    querySelector: (sel: string) => {
      if (page.throwOn?.includes(sel)) throw new Error(`fake page: ${sel} is not allowed`);
      return sel === 'meta[name=viewport]' ? meta : null;
    },
    querySelectorAll: (sel: string) => {
      if (page.throwOn?.includes(sel)) throw new Error(`fake page: ${sel} is not allowed`);
      if (sel.startsWith('a[href],button')) return actionables;
      if (sel.startsWith('input:not([type=hidden])')) return inputs;
      return [];
    },
    getElementsByTagName: () => ({ length: page.nodes ?? 120 }),
    getElementById: () => null,
    createRange: () => ({ selectNodeContents: () => undefined, getClientRects: () => [] }),
    createTreeWalker: () => ({ nextNode: () => null }),
    createElement: () => ({ getContext: () => ({ font: '', measureText: (t: string) => ({ width: t.length * 7 }) }) }),
  };
  const axeCfg = page.axe;
  const axeCalls: AxeCall[] = [];
  let virtualNow = 0;
  const spin = (ms: number): void => { const end = Date.now() + ms; while (Date.now() < end) { /* a slow page */ } };
  const ruleCount = axeCfg?.rules ?? 8;
  const axeObj: Record<string, unknown> = {
    version: '4.14.0',
    _running: axeCfg?.running === true,
    getRules: () => Array.from({ length: ruleCount }, (_, i) => ({ ruleId: i === 0 ? 'color-contrast' : i === 1 ? 'target-size' : `rule-${String(i)}` })),
    // Only the first tag stage reports the configured issues, as the real stages split the rules.
    run: async (_ctx: unknown, opts: { runOnly?: { type?: string; values?: string[] }; rules?: Record<string, unknown> }) => {
      const type = opts?.runOnly?.type;
      const stage = type === 'rule' ? String(opts.runOnly?.values?.[0]) : 'rules';
      axeCalls.push({ stage, type, disabled: Object.keys(opts?.rules ?? {}).filter((k) => (opts.rules?.[k] as { enabled?: boolean } | undefined)?.enabled === false) });
      if (axeCfg?.failWith !== undefined) throw new Error(axeCfg.failWith);
      axeObj['_running'] = true;
      const delay = typeof axeCfg?.delayMs === 'number' ? axeCfg.delayMs : (axeCfg?.delayMs?.[stage] ?? 0);
      if (axeCfg?.hang === stage) return new Promise(() => undefined);
      if (axeCfg?.virtualTime === true) virtualNow += delay;
      else if (delay > 0) await new Promise((r) => setTimeout(r, delay));
      axeObj['_running'] = false;
      const first = type === 'tag' && axeCalls.filter((c) => c.stage === 'rules').length === 1;
      return { violations: first ? (axeCfg?.violations ?? []) : [], incomplete: first ? (axeCfg?.incomplete ?? []) : [], passes: axeCfg?.passes ?? [{ id: 'p1' }, { id: 'p2' }] };
    },
  };
  const win: Record<string, unknown> = {
    innerWidth: width,
    innerHeight: height,
    devicePixelRatio: 3,
    scrollX: 0,
    scrollY: page.scrollY ?? 0,
    scrollTo: (o: { top?: number; left?: number }) => { win['scrollY'] = o.top ?? 0; win['scrollX'] = o.left ?? 0; },
    navigator: { userAgent: page.ua ?? 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0) Mobile', maxTouchPoints: page.touch === false ? 0 : 5 },
    location: { href: 'http://localhost/page', origin: 'http://localhost' },
    performance: { now: () => (axeCfg?.virtualTime === true ? virtualNow : Date.now() - t0), timeOrigin: t0 },
    getComputedStyle: (el: unknown) => {
      if (page.slowStyleMs !== undefined) spin(page.slowStyleMs);
      return styleOf.get(el) ?? ((el as Record<string, unknown> | null)?.['__style'] as Record<string, string> | undefined) ?? DEFAULT_STYLE;
    },
    axe: axeObj,
    __hoikeVitals: page.vitals,
    __hoikeBusy: page.busy,
  };
  win['window'] = win;
  const context = vm.createContext({ window: win, document: doc, location: win['location'], getComputedStyle: win['getComputedStyle'], NodeFilter: { SHOW_TEXT: 4 }, URL, setTimeout, clearTimeout, Promise, JSON, Math, Object, Array, String, Number, parseFloat, parseInt, Set, Error, isNaN });
  return { window: win, axeCalls, run: async (program: string) => (await vm.runInContext(program, context, { timeout: 5000 })) as unknown };
}
