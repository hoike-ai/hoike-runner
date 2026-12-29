import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { BrowserDriver } from '../core/driver.js';
import { createAgentBrowserDriver } from '../medium/browser/agent-browser-driver.js';
import { AB_BIN, closeBrowser, privateAgentBrowserEnv } from '../medium/browser/real-chrome.testkit.js';
import { withNamedSecrets } from './named-secrets.js';
import { storeFor } from './test-kit.js';

// Real Chrome: a page repeats what was typed into it, in each of these ways, and no picture of it is kept. A page that shows only dots keeps its picture.
//   HOIKE_AB_BIN=<agent-browser 0.45.1> npx vitest run src/secrets/shown-pictures.integration.test.ts
const S: Record<string, string> = { long: `${'hunter'}2-iiii`, long2: `${'WWWWWW'}9-mmmm`, pin: '482913', code: `${'Ab3d'}-Ef6h`, quote: `${'pa"ss'}\\word9` };
const on = (js: string): string => `<script>q.addEventListener('input',()=>{const v=q.value;${js}})</script>`;
const PAGES: Record<string, [string, string]> = {
  pinline: ['pin', on(`p.textContent=v`)],
  pinsame: ['pin', on(`p.textContent='You typed '+v`)],
  longline: ['long', on(`p.textContent=v`)],
  quote: ['quote', on(`p.textContent=v`)],
  upper: ['code', on(`p.style.textTransform='uppercase';p.textContent=v`)],
  split: ['long', on(`p.replaceChildren(...[...v].map(c=>{const i=document.createElement('input');i.style.width='30px';i.value=c;return i}))`)],
  spans: ['long', on(`p.replaceChildren(...[...v].map(c=>{const i=document.createElement('span');i.style.display='inline-block';i.textContent=c;return i}))`)],
  css: ['long', `<style>#p::after{content:attr(data-v)}</style>${on(`p.dataset.v=v`)}`],
  placeholder: ['long', on(`const i=document.createElement('input');i.placeholder=v;p.replaceChildren(i)`)],
  button: ['long', on(`const i=document.createElement('input');i.type='button';i.value=v;p.replaceChildren(i)`)],
  option: ['long', on(`p.innerHTML='<select><option></option></select>';p.querySelector('option').textContent=v`)],
  closed: ['long', on(`const h=document.createElement('div');h.attachShadow({mode:'closed'}).textContent=v;p.replaceChildren(h)`)],
};
describe.skipIf(!AB_BIN)('every way a page can show a value that was typed', () => {
  const priv = privateAgentBrowserEnv();
  const session = `z2p-${String(process.pid)}`;
  let server: http.Server; let origin = ''; let raw: ReturnType<typeof createAgentBrowserDriver>; let wall: BrowserDriver;
  beforeAll(async () => {
    server = http.createServer((req, res) => {
      const extra = PAGES[(req.url ?? '/').slice(1)]?.[1] ?? '';
      const type = req.url === '/reveal' ? 'password' : 'text';
      res.writeHead(200, { 'content-type': 'text/html' }).end(`<!doctype html><title>t</title><style>input,button,p,select{font-size:28px;caret-color:transparent}</style><label>Search <input id="q" type="${type}"></label><button id="r" onclick="q.type='text';document.title=q.value;console.log('typed',q.value)">Reveal</button><p id="p"></p>${extra}`);
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    origin = `http://localhost:${String((server.address() as AddressInfo).port)}`;
    raw = createAgentBrowserDriver(session, { binary: AB_BIN!, env: priv.env });
    wall = withNamedSecrets(raw, { secrets: storeFor([origin], S), allowedOrigins: () => [origin] });
  }, 60_000);
  afterAll(async () => { await closeBrowser(raw, { session, dir: priv.dir }); await new Promise<void>((r) => server.close(() => r())); priv.cleanup(); }, 60_000);
  const type = async (path: string, secret: string): Promise<void> => {
    await wall.open(`${origin}/${path}`);
    const ref = (await wall.snapshot()).elements.find((e) => e.name === 'Search')!.ref;
    await wall.dispatch({ kind: 'fill', target: { ref }, payload: `{{secret.${secret}}}` });
  };
  it.each(Object.keys(PAGES))('a page that shows the value: %s', async (p) => {
    await type(p, PAGES[p]![0]);
    const got = await wall.screenshot!().then(() => 'KEPT', (e: Error) => e.message);
    expect(got).toMatch(/no picture was kept/);
  }, 60_000);
  it('a reveal button: the picture shows dots, and text says nothing', async () => {
    const pics: string[] = [];
    for (const n of ['long', 'long2']) {
      await type('reveal', n);
      const ref = (await wall.snapshot()).elements.find((e) => e.name === 'Reveal')!.ref;
      await wall.dispatch({ kind: 'click', target: { ref } });
      pics.push(await wall.screenshot!().then((i) => Buffer.from(i.bytes).toString('base64'), (e: Error) => e.message));
      const w = wall as unknown as Record<string, (() => Promise<unknown>) | undefined>;
      const texts: string[] = [];
      for (const k of ['snapshot', 'tabs', 'takeTelemetry', 'layoutFacts', 'lookProbe', 'title', 'readConsole', 'readNetwork']) if (typeof w[k] === 'function') texts.push(`${k}:${JSON.stringify(await w[k]!().catch((e: Error) => e.message))}`);
      expect(texts.join()).not.toContain(S[n]!);
    }
    expect(pics[0]).toBe(pics[1]);
  }, 60_000);
});
