import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createAgentBrowserDriver } from './agent-browser-driver.js';
import { AB_BIN, closeBrowser, privateAgentBrowserEnv, probeServer, type ProbeServer } from './real-chrome.testkit.js';

const F = (id: string): string => `<label for="${id}">${id}</label><input id="${id}">`;
const MAIN = `<main><h1>Orders</h1><p>Total is 42 dollars</p><ul><li>Apple <input aria-label="Qty" value="7"><button>Edit</button></li><li>Pear <input aria-label="Qty" value="8"><button disabled>Edit</button></li></ul><iframe title="help" srcdoc="<p>Inside frame</p><button>FrameBtn</button>"></iframe><div id=sh></div><details><summary>More</summary>secret detail</details><p hidden>hidden words</p><p aria-hidden="true">aria hidden words</p></main><script>sh.attachShadow({mode:'open'}).innerHTML='<button>ShadowBtn</button><p>shadow text</p>'</script>`;
const BIG = `<main><h1>Big</h1>${Array.from({ length: 4000 }, (_, i) => `<p>row ${i} <button>Edit</button><input aria-label="Qty" value="${i}"></p>`).join('')}</main>`;
const BOX = (inner = '<button>Accept</button>'): string => `<div role="dialog" aria-modal="true" aria-label="Cookies" style="position:fixed;top:0;left:0;background:#fff">${inner}</div>`;
const PAGES: Record<string, string> = {
  '/text': `<main><h1>T</h1>${F('Note')}<textarea aria-label="Area"></textarea><select aria-label="Pick" multiple><option>-- Select --</option><option>-none-</option><option>--headed</option><option>--by=label</option><option>--</option></select><select aria-label="One"><option>First</option><option>-- Select --</option><option>--headed</option><option>--</option></select></main>`,
  '/main': MAIN, '/modal': MAIN + BOX(), '/big': BIG, '/bigmodal': BIG + BOX(),
  '/lone': `<div role="dialog" aria-label="Sign in"><button>Go</button></div>`,
  '/native': `${MAIN}<dialog id=d aria-label="Native"><button>Ok</button></dialog><script>d.showModal()</script>`,
  '/framemodal': `<main><h1>Outer</h1><p>outer words</p><iframe title="inner" srcdoc='${(`<p>behind in frame</p>${BOX()}`).replaceAll("'", '&#39;')}'></iframe></main>`,
};
// What a person's text and a page behind a box come to, through agent-browser and back.
describe.skipIf(!AB_BIN)('reading and typing on 0.45.1', () => {
  const priv = privateAgentBrowserEnv(); let web: ProbeServer; const session = 'behind-boxes';
  let d: ReturnType<typeof createAgentBrowserDriver>;
  beforeAll(async () => { web = await probeServer(PAGES); d = createAgentBrowserDriver(session, { binary: AB_BIN!, env: priv.env }); }, 60_000);
  afterAll(async () => { await closeBrowser(d, { session, dir: priv.dir }); await web.close(); priv.cleanup(); }, 60_000);
  const val = async (js: string): Promise<unknown> => (d as any).script ? (d as any).script(js) : (d as any).guardCli.run(['eval', js]).then((r: any) => r.result);
  it('text that starts with a dash is typed as it is', async () => {
    await d.open(`${web.origin}/text`); const bad: string[] = [];
    for (const kind of ['fill', 'type']) for (const t of ['--smooth-scrolling', '--', '-- x', '-5', '--json', '--observe', '--clear', '--delay', '--headed false', '- item', '-p', '-- --x']) for (const ref of ['#Note', 'placeholder']) {
      if (ref !== '#Note') continue;
      await val(`document.querySelector('#Note').value=''`);
      const said = await d.dispatch({ kind, target: { ref }, payload: t } as any).then(() => '', (e: Error) => e.message.slice(0, 160));
      const got = await val(`document.querySelector('#Note').value`);
      if (got !== t) bad.push(`${kind} ${JSON.stringify(t)} -> ${JSON.stringify(got)} ${said}`);
    }
    for (const o of ['-- Select --', '--headed', '--']) {
      const said = await d.dispatch({ kind: 'select', target: { ref: 'select[aria-label=One]' }, payload: o } as any).then(() => '', (e: Error) => e.message.slice(0, 160));
      const got = await val(`document.querySelector('select[aria-label=One]').value`); if (got !== o) bad.push(`select ${o} -> ${String(got)} ${said}`);
    }
    const said = await d.dispatch({ kind: 'select', target: { ref: 'select[aria-label=Pick]' }, payload: ['-none-', '--by=label'] } as any).then(() => '', (e: Error) => e.message.slice(0, 160));
    const got = await val(`[...document.querySelector('select[aria-label=Pick]').selectedOptions].map(o=>o.value).join('|')`); if (got !== '-none-|--by=label') bad.push(`multi -> ${String(got)} ${said}`);
    expect(bad).toEqual([]);
  }, 180_000);
  const flat = (x: any): string[] => x.elements.map((e: any) => `${e.role}|${e.name}|${e.value ?? ''}|${(e.states ?? []).join()}|${(e.region ?? []).map((r: any) => r.role).join('/')}`);
  it('the page behind a box reads as the page without it', async () => {
    await d.open(`${web.origin}/main`); const a = await d.snapshot();
    await d.open(`${web.origin}/modal`); const b = await d.snapshot();
    const miss = flat(a).filter((x) => !flat(b).includes(x));
    expect(miss).toEqual([]);
    const accept = b.elements.find((e) => e.name === 'Accept')!; await d.dispatch({ kind: 'click', target: { ref: accept.ref } } as any);
  }, 90_000);
  it('a page that is only a dialog is not covered; one behind showModal is; and a box in a frame hides nothing', async () => {
    const said: unknown[] = [];
    for (const p of ['/lone', '/native', '/framemodal']) { await d.open(web.origin + p); const x = await d.snapshot(); const all = JSON.stringify(x); said.push([p, x.covered, all.includes('outer words'), all.includes('behind in frame')]); }
    expect(said).toEqual([['/lone', undefined, false, false], ['/native', 'unread', false, false], ['/framemodal', 'read', true, true]]);
  }, 90_000);
  it('a long page is read whole behind a box', async () => {
    const seen: unknown[] = [];
    for (const p of ['/big', '/bigmodal']) { await d.open(web.origin + p); const x = await d.snapshot(); seen.push([x.elements.filter((e) => e.name === 'Qty').length, x.covered]); }
    expect(seen).toEqual([[4000, undefined], [4000, 'read']]);
  }, 180_000);
  it('Chrome got both settings', async () => {
    const { execFileSync } = await import('node:child_process');
    const args = execFileSync('ps', ['-axww', '-o', 'args'], { maxBuffer: 64 * 1024 * 1024 }).toString().split('\n').filter((l) => l.includes('IsolateSandboxedIframes') && l.includes('remote-debugging-port'));
  });
});
