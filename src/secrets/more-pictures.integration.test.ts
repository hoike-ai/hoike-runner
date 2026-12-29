import http from 'node:http';
import { writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { BrowserDriver } from '../core/driver.js';
import { createAgentBrowserDriver } from '../medium/browser/agent-browser-driver.js';
import { AB_BIN, closeBrowser, privateAgentBrowserEnv, sleep } from '../medium/browser/real-chrome.testkit.js';
import { withNamedSecrets } from './named-secrets.js';
import { storeFor } from './test-kit.js';

// From the third security review. More ways a page can show a typed value (made-up values), a value that is shown only for a moment, and what the check costs.
//   HOIKE_AB_BIN=<agent-browser 0.45.1> npx vitest run src/secrets/more-pictures.integration.test.ts --maxWorkers=1
const S: Record<string, string> = { long: `${'hunter'}2-iiii`, pin: '482913' };
const on = (js: string): string => `<script>q.addEventListener('input',()=>{const v=q.value;${js}})</script>`;
const PAGES: Record<string, [string, string]> = {
  none: ['long', ''],
  firstletter: ['long', `<style>#p::first-letter{color:red}</style>${on(`p.textContent=v`)}`],
  firstletterpin: ['pin', `<style>#p::first-letter{color:red}</style>${on(`p.textContent=v`)}`],
  zwsp: ['long', on(`p.textContent=[...v].join('\\u200b')`)],
  softhyphen: ['long', on(`p.textContent=v.slice(0,4)+'\\u00ad'+v.slice(4)`)],
  wbr: ['long', on(`p.innerHTML=[...v].join('<wbr>')`)],
  pindash: ['pin', on(`p.textContent=v.slice(0,3)+'-'+v.slice(3)`)],
  pinspace: ['pin', on(`p.textContent=v.slice(0,3)+' '+v.slice(3)`)],
  svg: ['long', on(`p.innerHTML='<svg width=600 height=60><text y=40 font-size=30></text></svg>';p.querySelector('text').textContent=v`)],
  marker: ['long', `<style>li.m::marker{content:attr(data-v)}</style>${on(`p.innerHTML='<ul><li class=m>.</li></ul>';p.querySelector('li').dataset.v=v;const s=document.createElement('style');s.textContent='li.m::marker{content:"'+v+'"}';document.head.append(s)`)}`],
  editable: ['long', on(`p.contentEditable='true';p.textContent=v`)],
  oopif: ['long', `<iframe id="f" width="700" src="OTHER/frame"></iframe>${on(`f.contentWindow.postMessage(v,'*')`)}`],
  sameframe: ['long', `<iframe id="f" width="700" src="/frame"></iframe>${on(`f.contentWindow.postMessage(v,'*')`)}`],
  number: ['pin', on(`const i=document.createElement('input');i.type='number';i.value=v;p.replaceChildren(i)`)],
  tel: ['pin', on(`const i=document.createElement('input');i.type='tel';i.value=v;p.replaceChildren(i)`)],
};
describe.skipIf(!AB_BIN)('more ways a page shows a typed value', () => {
  const priv = privateAgentBrowserEnv();
  const session = `z3p-${String(process.pid)}`;
  let server: http.Server; let origin = ''; let raw: ReturnType<typeof createAgentBrowserDriver>; let wall: BrowserDriver; let ms = 0;
  let afterShot: (() => Promise<void>) | undefined;
  beforeAll(async () => {
    server = http.createServer((req, res) => {
      const path = (req.url ?? '/').slice(1); res.writeHead(200, { 'content-type': 'text/html' });
      if (path === 'frame') return void res.end(`<body style="font-size:28px"><script>addEventListener('message',e=>{document.body.textContent=e.data})</script>`);
      if (path === 'blocker') return void res.end(`<script>setTimeout(()=>{for(;;);},300)</script>`);
      if (path === 'big') return void res.end(`<!doctype html><title>t</title><label>Search <input id="q"></label>${'<div><span>row</span> <b>cell</b></div>'.repeat(10_000)}`);
      const extra = path === 'toast' ? on(`p.textContent=v;setTimeout(()=>{p.textContent=''},${String(ms)})`) : (PAGES[path]?.[1] ?? '').replace('OTHER', origin.replace('localhost', '127.0.0.1'));
      res.end(`<!doctype html><title>t</title><style>input,button,p,select{font-size:28px;caret-color:transparent}</style><label>Search <input id="q"></label><p id="p"></p>${extra}`);
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    origin = `http://localhost:${String((server.address() as AddressInfo).port)}`;
    raw = createAgentBrowserDriver(session, { binary: AB_BIN!, env: priv.env });
    const real = raw.screenshot!.bind(raw);
    raw.screenshot = async (...a: []) => { const i = await real(...a); await afterShot?.(); return i; };
    wall = withNamedSecrets(raw, { secrets: storeFor([origin], S), allowedOrigins: () => [origin] });
  }, 60_000);
  afterAll(async () => { await closeBrowser(raw, { session, dir: priv.dir }); server.closeAllConnections(); await new Promise<void>((r) => server.close(() => r())); priv.cleanup(); }, 60_000);
  const type = async (path: string, secret: string): Promise<void> => {
    await wall.open(`${origin}/${path}`);
    const ref = (await wall.snapshot()).elements.find((e) => e.name === 'Search')!.ref;
    await wall.dispatch({ kind: 'fill', target: { ref }, payload: `{{secret.${secret}}}` });
  };
  const shot = (): Promise<string> => wall.screenshot!().then((i) => Buffer.from(i.bytes).toString('base64'), (e: Error) => `NO ${e.message}`);
  let clean = '';
  it('a page that shows only dots keeps its picture', async () => { await type('none', 'long'); clean = await shot(); expect(clean.slice(0, 2)).not.toBe('NO'); }, 60_000);
  it.each(Object.keys(PAGES).filter((p) => p !== 'none'))('shown: %s', async (p) => {
    await type(p, PAGES[p]![0]); await sleep(150);
    const got = await shot();
    if (!got.startsWith('NO') && process.env['SEC2_OUT']) writeFileSync(`${process.env['SEC2_OUT']}/s3-${p}.png`, Buffer.from(got, 'base64'));
    expect(got.slice(0, 200)).toMatch(/^NO no picture was kept: the page shows/);
  }, 60_000);
  it('the value goes away between the picture and the check', async () => {
    ms = 60_000; await type('toast', 'long');
    afterShot = async () => { await raw.raw!(['eval', `document.getElementById('p').textContent=''`]).catch(async () => { await raw.evalScript!(`document.getElementById('p').textContent=''`); }); };
    const got = await shot(); afterShot = undefined;
    if (!got.startsWith('NO') && process.env['SEC2_OUT']) writeFileSync(`${process.env['SEC2_OUT']}/s3-gone.png`, Buffer.from(got, 'base64'));
    expect(got.slice(0, 200)).toMatch(/^NO /);
  }, 60_000);
  it('a value shown for a moment, no help from the test', async () => {
    const said: string[] = [];
    for (const m of [200, 300, 400, 500, 600, 700, 800, 900, 1000, 1100, 1200, 1400]) {
      ms = m; await type('toast', 'long'); const got = await shot();
      if (!got.startsWith('NO') && got !== clean && process.env['SEC2_OUT']) writeFileSync(`${process.env['SEC2_OUT']}/s3-toast-${String(m)}.png`, Buffer.from(got, 'base64'));
      said.push(`${String(m)}:${got.startsWith('NO') ? 'refused' : got === clean ? 'clean' : 'LEAK'}`);
    }
    process.stdout.write(`TOAST ${said.join(' ')}\n`);
    expect(said.filter((x) => x.endsWith('LEAK'))).toEqual([]);
  }, 90_000);
  it('what the check costs', async () => {
    for (const p of ['none', 'big']) {
      await type(p, 'long'); const t: number[] = [];
      for (let i = 0; i < 4; i++) { const at = Date.now(); const n = (await raw.shownText!()).length; t.push(Date.now() - at); if (i === 0) process.stdout.write(`COST ${p} pieces=${String(n)}\n`); }
      process.stdout.write(`COST ${p}: ${t.join(' ')} ms\n`);
    }
    await type('none', 'long');
    await raw.evalScript!(`window.open('/blocker','_blank','noopener');1`); await sleep(1500);
    const at = Date.now(); const r = await raw.shownText!().then(() => 'read', (e: Error) => e.message);
    process.stdout.write(`COST another tab is busy: ${String(Date.now() - at)} ms ${r}\n`);
  }, 90_000);
});
