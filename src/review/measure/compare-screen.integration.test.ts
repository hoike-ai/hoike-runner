import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { LayoutItem } from '../../contract/compare.js';
import type { BrowserDriver } from '../../core/driver.js';
import { createAgentBrowserDriver } from '../../medium/browser/agent-browser-driver.js';
import { AB_BIN, closeBrowser, privateAgentBrowserEnv, probeServer, type ProbeServer } from '../../medium/browser/real-chrome.testkit.js';
import { measureForCompare, type CompareDeps } from './compare-screen.js';

// Opt-in: a compare capture in a real Chrome, against pages of a server on this computer.
//   HOIKE_AB_BIN=/path/to/agent-browser pnpm vitest run compare-screen.integration

const TYPED = `typed-${String(process.pid)}`;
const CSS = 'body{margin:0;font:16px/20px Arial} section,main,header{display:block}';

const PAGE = `<!doctype html><title>Books</title><style>${CSS}
  @keyframes in { from { opacity: 0; transform: translateY(40px) } to { opacity: 1; transform: none } }
  @keyframes spin { to { transform: translateX(300px) } }
  #fade { opacity: 0; animation: in 30s forwards }
  #spin { width: 20px; height: 20px; background: red; animation: spin 7s linear infinite }
  header { position: sticky; top: 0; height: 40px; background: #eee }
  #box { height: 60px; overflow-y: auto } #card { width: 200px; border: 1px solid #000; padding: 4px }
  #late { margin-top: 3000px } #sr { position: absolute; width: 1px; height: 1px; overflow: hidden }
</style>
<header><a href="/x">Home</a></header>
<main aria-label="Shelf"><h1>New books</h1>
  <p id="fade">Fades in slowly</p><div id="spin"></div>
  <p style="width:120px">One two three four <b>five</b> six seven eight nine ten</p>
  <div id="card"><span>In a card</span></div>
  <button><span>Save</span></button>
  <label>City <input id="city"></label><textarea aria-label="Notes"></textarea><div contenteditable="true" aria-label="Editor">${TYPED}</div>
  <div id="box"><p style="height:200px">Scrolls inside</p></div>
  <p hidden>Hidden words</p><span id="sr">For screen readers</span>
  <div id="host"></div>
  <p id="late">Far below</p><div id="lazy"></div>
</main>
<script>
  document.getElementById('host').attachShadow({ mode: 'open' }).innerHTML = '<p>In a shadow</p>';
  document.getElementById('city').value = '${TYPED}'; document.querySelector('textarea').value = '${TYPED}'; document.getElementById('city').focus({ preventScroll: true });
  new IntersectionObserver((seen, o) => { if (seen.some((s) => s.isIntersecting)) { o.disconnect(); document.getElementById('lazy').innerHTML = '<h2>Loaded late</h2>'; } }).observe(document.getElementById('late'));
</script>`;
const MOVING = `<!doctype html><style>${CSS}</style><p id="n">0</p><script>let n = 0; setInterval(() => { document.getElementById('n').textContent = String(++n); }, 40);</script>`;
const MANY = `<!doctype html><style>${CSS}</style><main>${Array.from({ length: 3_500 }, (_, i) => `<p>Row ${String(i)}</p>`).join('')}</main>`;

describe.skipIf(!AB_BIN)('a compare capture in a real browser', () => {
  const priv = privateAgentBrowserEnv();
  const session = `cmp-${String(process.pid)}`;
  let server: ProbeServer;
  let driver: BrowserDriver;

  beforeAll(async () => {
    server = await probeServer({ '/': PAGE, '/moving': MOVING, '/many': MANY });
    driver = createAgentBrowserDriver(session, { binary: AB_BIN!, env: priv.env });
  });
  afterAll(async () => {
    await closeBrowser(driver as BrowserDriver | undefined, { session, dir: priv.dir });
    await (server as ProbeServer | undefined)?.close().catch(() => undefined);
    priv.cleanup();
  });

  const capture = async (path: string, deps: CompareDeps = {}) => {
    await driver.open(`${server.origin}${path}`);
    return (await measureForCompare(driver, { device: { width: 1280, height: 800, scale: 1, touch: false }, snapshot: await driver.snapshot() }, deps))!;
  };
  const facts = async (script: string): Promise<unknown> => { const [r] = await driver.reviewBatch!([{ kind: 'eval', script }]); return r?.ok === true ? r.value : r; };

  it('is the same list twice, of what a person sees, with where it is', async () => {
    const one = await capture('/');
    const two = await capture('/');
    expect(one.gaps).toEqual([]);
    expect(two.layout).toEqual(one.layout);
    const { layout } = one;
    const named = (name: string): LayoutItem => { const f = layout.find((i) => i.name === name); expect(f, `${name} in ${JSON.stringify(layout)}`).toBeDefined(); return f!; };

    expect(named('New books')).toMatchObject({ role: 'heading', landmark: { role: 'main', name: 'Shelf' }, lines: 1 });
    expect(named('Home')).toMatchObject({ role: 'link', pinned: 'sticky', landmark: { role: 'banner' } });
    expect(named('Scrolls inside')).toMatchObject({ pinned: 'inner-scroll' });
    expect(named('Save').role).toBe('button');
    // The words of a paragraph are one item, with its lines, and the bold word in it is no item of its own.
    const wrapped = named('One two three four five six seven eight nine ten');
    expect(wrapped).toMatchObject({ role: 'text', heading: 'New books' });
    expect(wrapped.lines).toBeGreaterThan(2);
    expect(layout.some((i) => i.name === 'five')).toBe(false);
    // A painted box is an item, and what is in it says so.
    const card = layout[named('In a card').parent!]!;
    expect(card).toMatchObject({ role: 'block', box: { w: 210 } });
    // What fades in is where it ends up, though its animation takes 30 seconds; what loads on scroll is there.
    expect(named('Fades in slowly').lines).toBe(1);
    expect(named('Loaded late').role).toBe('heading');
    expect(named('Far below').box.y).toBeGreaterThan(3_000);
    expect(named('In a shadow').role).toBe('text');
    expect(layout.some((i) => /Hidden words|screen readers/.test(i.name ?? ''))).toBe(false);
    // Never what somebody typed.
    expect(layout.filter((i) => i.role === 'textbox').map((i) => i.name)).toEqual(['City', 'Notes', 'Editor']);
    expect(JSON.stringify(layout)).not.toContain(TYPED);
  }, 60_000);

  it('leaves the page as the step left it: scrolled where it was, its endless animation going, no style sheet', async () => {
    await driver.open(`${server.origin}/`);
    await facts(`window.scrollTo({ top: 300, behavior: 'instant' })`);
    await measureForCompare(driver, { device: { width: 1280, height: 800, scale: 1, touch: false } });
    expect(await facts(`[Math.round(window.scrollY), document.adoptedStyleSheets.length, typeof window.__hoikeCompare, document.getElementById('spin').getAnimations()[0].playState]`)).toEqual([300, 0, 'undefined', 'running']);
  }, 60_000);

  it('a page that never holds still is a gap, and is captured all the same', async () => {
    const out = await capture('/moving');
    expect(out.gaps.map((g) => g.code)).toEqual(['not_settled']);
    expect([out.layout.length, out.images.length]).toEqual([1, 1]);
  }, 60_000);

  it('stops at the most items and the most screenshots, and says so', async () => {
    const out = await capture('/many', { segments: 4 });
    expect(out.layout).toHaveLength(3_000);
    expect(out.images).toHaveLength(4);
    expect(out.gaps.map((g) => g.code)).toEqual(['layout_cut', 'page_cut']);
  }, 60_000);
});
