import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createAgentBrowserDriver } from './agent-browser-driver.js';
import { AB_BIN, closeBrowser, privateAgentBrowserEnv, probeServer, type ProbeServer } from './real-chrome.testkit.js';

// Two things agent-browser changed since 0.27.0 in the tree that `parseSnapshot` reads: a hint after a control that shares its name (0.43.0), and only the top `aria-modal` box is shown (0.45.1).
const ROWS = `<main><h1>Orders</h1><ul><li>Apple <input aria-label="Qty" value="7"><button>Edit</button></li><li>Pear <input aria-label="Qty" value="8"><button disabled>Edit</button></li></ul></main>`;
const MODAL = `<main><h1>Orders</h1><p>Total is 42 dollars</p></main><div role="dialog" aria-modal="true" aria-label="Cookies"><button>Accept</button></div>`;
const LONE = `<div role="dialog" aria-label="Sign in"><button>Go</button></div>`;
const NATIVE = `<main><p>Total is 42 dollars</p></main><dialog id="d" aria-label="Cookies"><button>Accept</button></dialog><script>d.showModal()</script>`;
describe.skipIf(!AB_BIN)('the page tree', () => {
  const priv = privateAgentBrowserEnv(); let web: ProbeServer; const session = 'page-tree';
  let d: ReturnType<typeof createAgentBrowserDriver>;
  beforeAll(async () => { web = await probeServer({ '/rows': ROWS, '/modal': MODAL, '/framed': '<h1>Frame</h1><iframe src="/modal"></iframe>', '/native': NATIVE,
    '/lone': LONE, '/loneframe': '<h1>Frame</h1><iframe src="/lone"></iframe>', '/both': '<iframe src="/lone"></iframe><iframe src="/modal"></iframe>', '/nativeframe': '<h1>Frame</h1><iframe src="/native"></iframe>',
    '/ariahidden': MODAL.replace('<main>', '<main aria-hidden="true">') }); d = createAgentBrowserDriver(session, { binary: AB_BIN!, env: priv.env }); }, 60_000);
  afterAll(async () => { await closeBrowser(d, { session, dir: priv.dir }); await web.close(); priv.cleanup(); }, 60_000);
  it('controls that share a name keep their value, state and region', async () => {
    await d.open(`${web.origin}/rows`);
    const e = (await d.snapshot()).elements;
    expect(e.filter((x) => x.name === 'Qty').map((x) => x.value).sort()).toEqual(['7', '8']);
    expect(e.filter((x) => x.name === 'Edit' && x.states?.includes('disabled') === true)).toHaveLength(1);
    expect(e.filter((x) => x.name === 'Edit').every((x) => x.region?.some((r) => r.role === 'main') === true)).toBe(true);
  }, 60_000);
  it('the page behind an aria-modal box is still read', async () => {
    await d.open(`${web.origin}/modal`);
    const s = await d.snapshot();
    expect(JSON.stringify(s)).toContain('Total is 42 dollars');
    expect([s.covered, s.dialogs, s.elements.find((x) => x.name === 'Accept')?.region]).toEqual(['read', [{ role: 'dialog', name: 'Cookies' }], [{ role: 'dialog', name: 'Cookies' }]]);
    await d.dispatch({ kind: 'click', target: { ref: s.elements.find((x) => x.name === 'Accept')!.ref } }); // the refs are of the read that is given
    await d.open(`${web.origin}/framed`);
    const f = await d.snapshot();
    expect([f.covered, JSON.stringify(f.text).includes('Total is 42 dollars')]).toEqual(['read', true]);
  }, 60_000);
  it('a page with no box over it is not covered, and one behind showModal says it was not read', async () => {
    await d.open(`${web.origin}/rows`);
    expect((await d.snapshot()).covered).toBeUndefined();
    await d.open(`${web.origin}/native`);
    expect((await d.snapshot()).covered).toBe('unread');
  }, 60_000);
  it.each([['/lone', undefined], ['/loneframe', undefined], ['/both', 'read'], ['/nativeframe', 'unread'], ['/ariahidden', 'unread']])('only a modal box is said to cover a page: %s is %s', async (path, covered) => {
    await d.open(web.origin + path);
    expect((await d.snapshot()).covered).toBe(covered);
  }, 60_000);
});
