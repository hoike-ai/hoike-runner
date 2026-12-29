import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { BrowserDriver } from '../core/driver.js';
import { createAgentBrowserDriver } from '../medium/browser/agent-browser-driver.js';
import { AB_BIN, closeBrowser, privateAgentBrowserEnv, probeServer, type ProbeServer } from '../medium/browser/real-chrome.testkit.js';
import { lookSchema } from '../contract/result.js';
import { lookAt, type LookCheck, type LookProblem, type LookReport } from './report.js';

// Opt-in: the look check in a real Chrome, against pages served on 127.0.0.1.
//   HOIKE_AB_BIN=/path/to/agent-browser pnpm vitest run src/look/look.integration.test.ts

const page = (css: string, body: string, head = ''): string => `<!doctype html><html><head><meta charset="utf-8">${head}<style>${css}</style></head><body>${body}</body></html>`;
const CARD = '<div class="card" id="plan" role="region" aria-label="Your plan">Plan</div><div class="card">Usage</div><button class="go">Save</button>';
/** A red square, and a wide one. */
const svg = (w: number, h: number): string => `<svg xmlns="http://www.w3.org/2000/svg" width="${String(w)}" height="${String(h)}"><rect width="100%" height="100%" fill="red"/></svg>`;
const PNG = "const c=document.createElement('canvas');c.width=200;c.height=100;c.getContext('2d').fillRect(0,0,200,100);const u=c.toDataURL('image/png');for(const i of document.querySelectorAll('img.png'))i.src=u;";

const PAGES: Record<string, string> = {
  '/undefined': page(':root{--line:#ccc} .card{border:1px solid var(--line);border-color:var(--line-strong)} .go{background:var(--accent)}', CARD),
  '/fallback': page('.card{border:1px solid var(--line-strong, #ccc)} .go{background:var(--accent, var(--accent-2, teal));color:var(--ink,)}', CARD),
  '/fallback-undefined': page('.card{color:var(--a, var(--b))}', CARD),
  // Each of these draws what it should, or draws nothing at all.
  '/fine': page(`:root{--empty: ;--line:red} .scope{--local:blue} .scope .go{color:var(--local)}
    .card{border-color:var(--gone)} #plan.card{border-color:red} div.card{border-color:green}
    .go{box-shadow:var(--empty) 0 0 1px red}
    .card{padding:var(--gone2) !important} .card{padding:3px !important}
    .hidden{display:none;color:var(--gone3)} .nobody{color:var(--gone4)} .go:hover{color:var(--gone5)}
    @media print{.card{color:var(--gone6)}} @supports (nope:nope){.card{color:var(--gone7)}}
    @layer base, top; @layer top{.card{margin:1px}} @layer base{.card{margin:var(--gone8)}}
    @layer base{#plan{color:var(--gone9)}} .card{color:red}
    @property --later{syntax:"*";inherits:false} .go{outline-color:var(--later)}
    [style]{gap:4px !important}`, `<div class="scope">${CARD}</div><p class="hidden">x</p><p style="gap:var(--gone10)">y</p>`),
  // What wins: a later rule, a rule of a later layer, an important one, a nested one, a pseudo-element, a style attribute, a shadow root.
  '/wins': page(`.card{color:red} .card{color:var(--w-later)} @layer a{.go{margin:3px}} .go{margin:var(--w-layer)}
    .card{padding:var(--w-important) !important} #plan{padding:3px}
    .wrap{& .in{outline:1px solid var(--w-nested)}} .go::before{content:"x";color:var(--w-before)}
    @media screen{.media{font-size:var(--w-media)}} :where(#plan).card{gap:var(--w-where)} div{gap:1px}`,
    `${CARD}<div class="wrap"><i class="in">i</i></div><b class="media">m</b><u style="color:var(--w-inline)">u</u><x-box></x-box>
    <script>document.querySelector('x-box').attachShadow({mode:'open'}).innerHTML='<style>b{color:var(--w-shadow)}</style><b>s</b>'</script>`),
  '/below': page('.far{margin-top:5000px;color:var(--gone)}', '<p class="far">far</p>'),
  // The name that needs defining, through two others, and what two rules miss is one problem.
  '/chain': page(':root{--a:var(--b);--b:var(--gone)} .card{border-color:var(--a)} .go{color:var(--gone)}', CARD),
  '/cycle': page(':root{--a:var(--b);--b:var(--a)} .card{border-color:var(--a)}', CARD),
  '/type': page(':root{--r:red;--w:4px;--n:4} .card{border-radius:var(--r);border:var(--w) solid var(--r)} .go{padding:calc(var(--n) * 1px);border-radius:var(--n)px} .go{--r:9px} .go{border-top-left-radius:var(--r)}', CARD),
  '/images': page('img{display:block} .wide{width:300px;height:300px} .cover{width:300px;height:300px;object-fit:cover} .own{width:100px;height:50px}',
    `<img class="png wide" alt="Team"><img class="png cover" alt="Cover"><img class="png own" alt="Own"><img src="/logo.svg" width="90" height="20" alt="Logo">
    <img src="/gone.png?token=abc" width="40" height="40" alt="Photo"><img src="/far.png" loading="lazy" width="40" height="40" style="margin-top:9000px" alt="Far"><script>${PNG}</script>`),
  '/screen': page('body{background:#fff} .wide{width:3000px;height:10px} .pale{color:#bbb} .cut{width:60px;overflow:hidden;white-space:nowrap} .sr{position:absolute;width:1px;height:1px;overflow:hidden}',
    '<div class="wide"></div><p class="pale">Too pale</p><p class="pale">Also pale</p><p class="cut">A sentence that does not fit in its box</p><span class="sr">For screen readers</span>'),
  '/clean': page('body{background:#fff;color:#111}', '<h1>Plans</h1><p>All of it is fine.</p>'),
};
/** A page the size of a real app's: many rules, all of which use variables, on many elements. */
PAGES['/large'] = page(
  `:root{${Array.from({ length: 200 }, (_, i) => `--c${String(i)}:#${String(100 + i)}`).join(';')}} ${Array.from({ length: 2000 }, (_, i) => `.r${String(i)}{color:var(--c${String(i % 200)});border:1px solid var(--c${String((i + 7) % 200)})}`).join('')}`,
  Array.from({ length: 3000 }, (_, i) => `<div class="r${String(i % 2000)}">Row ${String(i)}</div>`).join(''));

describe.skipIf(!AB_BIN)('the look check in a real browser', () => {
  const priv = privateAgentBrowserEnv();
  const session = `look-${String(process.pid)}`;
  let server: ProbeServer;
  let other: ProbeServer;
  let driver: BrowserDriver;

  beforeAll(async () => {
    other = await probeServer({ '/far.css': '' });
    PAGES['/sheets'] = page('.a{color:red}', '<p class="linked">x</p>', `<link rel="stylesheet" href="/site.css?v=8f2"><link rel="stylesheet" href="${other.origin}/far.css?token=abc">`);
    server = await probeServer(PAGES, { files: { '/site.css': { type: 'text/css', body: '.linked{border-color:var(--gone)}' }, '/logo.svg': { type: 'image/svg+xml', body: svg(50, 50) } } });
    driver = createAgentBrowserDriver(session, { binary: AB_BIN!, env: priv.env });
  });
  afterAll(async () => {
    await closeBrowser(driver as BrowserDriver | undefined, { session, dir: priv.dir });
    await (server as ProbeServer | undefined)?.close().catch(() => undefined);
    await (other as ProbeServer | undefined)?.close().catch(() => undefined);
    priv.cleanup();
  });

  const look = async (path: string): Promise<LookReport> => {
    await driver.open(`${server.origin}${path}`);
    return lookSchema.parse(await driver.look!());
  };
  const names = (problems: LookProblem[]): string[] => problems.map((p) => p.style!.variable).sort();
  const of = (r: LookReport, check: LookCheck) => r.checks.find((c) => c.check === check);

  it('finds a style whose variable nobody defined, and says where (opt-in)', async () => {
    const r = await look('/undefined');
    expect(r.problems).toHaveLength(2);
    expect(r.problems[0]).toMatchObject({ check: 'hk:undefined-style', style: { variable: '--line-strong', properties: ['border-color'], rule: '.card' }, element: { selector: 'div#plan', role: 'region', name: 'Your plan' }, count: 2 });
    expect(r.problems[0]!.box!.w).toBeGreaterThan(100);
    expect(r.problems[1]).toMatchObject({ style: { variable: '--accent', properties: ['background'], rule: '.go' }, element: { selector: 'button.go', role: 'button', name: 'Save' }, count: 1 });
    expect([r.status, of(r, 'hk:undefined-style'), of(r, 'hk:style-type'), of(r, 'hk:broken-image')]).toEqual(['checked', { check: 'hk:undefined-style', outcome: 'failed' }, { check: 'hk:style-type', outcome: 'passed' }, { check: 'hk:broken-image', outcome: 'inapplicable' }]);
  }, 120_000);

  it('finds nothing where there is a fallback, and names the variable that a fallback is missing (opt-in)', async () => {
    const r = await look('/fallback');
    expect([r.problems, of(r, 'hk:undefined-style')?.outcome]).toEqual([[], 'passed']);
    expect(names((await look('/fallback-undefined')).problems)).toEqual(['--b']);
  }, 120_000);

  it('leaves out a style that is overridden, hidden, not in force or without a value on purpose (opt-in)', async () => {
    expect((await look('/fine')).problems).toEqual([]);
  }, 120_000);

  it('finds one that wins, wherever it is written (opt-in)', async () => {
    expect(names((await look('/wins')).problems)).toEqual(['--w-before', '--w-important', '--w-inline', '--w-later', '--w-layer', '--w-media', '--w-nested', '--w-shadow', '--w-where']);
  }, 120_000);

  it('names the variable that is really missing, once (opt-in)', async () => {
    expect((await look('/chain')).problems).toMatchObject([{ style: { variable: '--gone', properties: ['border-color', 'color'] }, count: 3 }]);
    expect((await look('/cycle')).problems).toMatchObject([{ check: 'hk:undefined-style', style: { variable: '--a' } }]);
  }, 120_000);

  it('finds a value of the wrong type, apart from one that is not there (opt-in)', async () => {
    const { problems } = await look('/type');
    expect(problems).toMatchObject([
      { check: 'hk:style-type', style: { variable: '--r', properties: ['border-radius'], rule: '.card', value: 'red' }, count: 2 },
      { check: 'hk:style-type', style: { variable: '--n', properties: ['border-radius'], rule: '.go' }, count: 1 },
    ]);
  }, 120_000);

  it('finds a broken and a stretched image, and leaves drawings, crops and images not asked for yet alone (opt-in)', async () => {
    const r = await look('/images');
    expect(r.problems).toMatchObject([
      { check: 'hk:stretched-image', element: { name: 'Team' }, image: { shown: { width: 300, height: 300 }, natural: { width: 200, height: 100 } } },
      { check: 'hk:broken-image', element: { name: 'Photo' }, image: { address: `${server.origin}/gone.png` } },
    ]);
    expect([r.status, of(r, 'hk:undefined-style')?.outcome]).toEqual(['checked', 'inapplicable']);
  }, 120_000);

  it('names the stylesheet without its query, and those it may not read (opt-in)', async () => {
    const r = await look('/sheets');
    expect(r.problems).toMatchObject([{ style: { variable: '--gone', sheet: `${server.origin}/site.css`, rule: '.linked' } }]);
    expect([r.status, r.reason, r.notReadable, of(r, 'hk:style-type')?.outcome]).toEqual(['partly', 'sheets_not_readable', [`${other.origin}/far.css`], 'cantTell']);
  }, 120_000);

  it('says no place for an element that is not on the picture (opt-in)', async () => {
    const [p] = (await look('/below')).problems;
    expect(p).toMatchObject({ style: { variable: '--gone' } });
    expect(p!.box).toBeUndefined();
  }, 120_000);

  it('on a new screen also finds sideways scroll and faint text, and leaves cut-off text to a person (opt-in)', async () => {
    await driver.open(`${server.origin}/screen`);
    const r = lookSchema.parse((await lookAt(driver, { newScreen: true })).look);
    expect(r.checks).toHaveLength(7);
    expect(r.problems).toMatchObject([
      { check: 'hk:reflow', outcome: 'failed', sideways: { page: 3008 } },
      { check: 'hk:clipped-text', outcome: 'cantTell', text: 'A sentence that does not fit in its box' },
      { check: 'axe:color-contrast', outcome: 'failed', contrast: { text: '#bbbbbb', background: '#ffffff', needs: 4.5 }, count: 2 },
    ]);
    expect(r.status).toBe('checked');
  }, 120_000);

  it('passes a clean screen, and says what it took (opt-in)', async () => {
    const took: string[] = [];
    for (const path of ['/clean', '/large']) {
      await driver.open(`${server.origin}${path}`);
      const again = (await lookAt(driver)).look!;
      const first = (await lookAt(driver, { newScreen: true })).look!;
      took.push(`${path}: ${String(again.ms)} ms, on a new screen ${String(first.ms)} ms (${first.status}${first.reason !== undefined ? `, ${first.reason}` : ''})`);
      if (path === '/clean') expect([first.status, first.problems, first.checks.map((c) => c.outcome)]).toEqual(['checked', [], ['inapplicable', 'inapplicable', 'inapplicable', 'inapplicable', 'passed', 'passed', 'passed']]);
      else expect(first.problems.filter((p) => p.style !== undefined)).toEqual([]);
    }
    console.log(took.join('\n'));
  }, 120_000);
});
