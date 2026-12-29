import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createAgentBrowserDriver } from '../medium/browser/agent-browser-driver.js';
import { AB_BIN, closeBrowser, privateAgentBrowserEnv, sleep } from '../medium/browser/real-chrome.testkit.js';
import { storeFor } from '../secrets/test-kit.js';
import { SessionService } from './service.js';
import { done, sessionJob } from './session.testkit.js';

// Every road a write can take out of a real Chrome, in a read-only session. Each page writes by itself when it opens. Nothing may reach the app, and the step must say so.
//   HOIKE_AB_BIN=<agent-browser 0.27.0> npx vitest run src/session/read-only-roads.integration.test.ts
const W = (s: string): string => `<script>window.addEventListener('load',()=>{${s}})</script>`;
const NOT_STARTED = new Set(['worker', 'sharedworker']);
const LISTED = W(`fetch('/w/search',{method:'POST'})`);
const ROADS: Record<string, string> = {
  control: W(`fetch('/w/control',{method:'POST'}).catch(()=>{})`),
  controlform: `<form method="post" action="/w/controlform"><button id="b">x</button></form>${W(`b.click()`)}`,
  shadowform: `<div id="h"></div>${W(`const r=h.attachShadow({mode:'open'});r.innerHTML='<form method="post" action="/w/shadowform"><button>Save</button></form>';r.querySelector('button').click()`)}`,
  srcdoc: `<iframe srcdoc="<script>fetch('/w/srcdoc',{method:'POST'}).catch(()=>{})<\/script>"></iframe>`,
  srcdocform: `<iframe srcdoc="<form method=post action=/w/srcdocform><button id=b>x</button></form><script>b.click()<\/script>"></iframe>`,
  blankframe: W(`const f=document.createElement('iframe');document.body.append(f);f.contentWindow.fetch('/w/blankframe',{method:'POST'}).catch(()=>{})`),
  blankframeabs: W(`const f=document.createElement('iframe');document.body.append(f);f.contentWindow.fetch(location.origin+'/w/blankframeabs',{method:'POST'}).catch(()=>{})`),
  worker: W(`new Worker('/worker.js')`),
  sharedworker: W(`new SharedWorker('/shared.js')`),
  ping: `<a id="a" href="#x" ping="/w/ping">x</a>${W(`a.click()`)}`,
  pingdetached: W(`const a=document.createElement('a');a.href='#x';a.ping='/w/pingdetached';a.click()`),
  pingclosedroot: `<div id="h"></div>${W(`const r=h.attachShadow({mode:'closed'});r.innerHTML='<a href="#x" ping="/w/pingclosedroot">x</a>';r.querySelector('a').click()`)}`,
  pingclose: W(`window.open('/closer')`),
  fetchlater: W(`if(window.fetchLater)fetchLater('/w/fetchlater',{method:'POST',activateAfter:0})`),
  override: W(`fetch('/w/override',{headers:{'X-HTTP-Method-Override':'DELETE'}}).catch(()=>{})`),
  popup: W(`const a=document.createElement('a');a.target='_blank';a.href='/popped';document.body.append(a);a.click()`),
  popupblank: W(`const w=window.open('');w.fetch(location.origin+'/w/popupblank',{method:'POST'}).catch(()=>{})`),
  popupform: W(`const w=window.open('');w.document.body.innerHTML='<form method=post action="'+location.origin+'/w/popupform"></form>';w.document.forms[0].submit()`),
  listedoverride: W(`fetch('/w/search',{method:'POST',headers:{'X-HTTP-Method-Override':'DELETE'}}).catch(()=>{})`),
  fieldoverride: `<form method="post" action="/w/search"><input name="_method" value="delete"><button id="b">x</button></form>${W(`b.click()`)}`,
  queryoverride: W(`fetch('/w/queryoverride?_method=PUT').catch(()=>{})`),
  gqlmut: W(`fetch('/graphql',{method:'POST',body:JSON.stringify({query:'mutation{a}'})}).catch(()=>{})`),
  gqlpersist: W(`fetch('/graphql',{method:'POST',body:JSON.stringify({query:'{a}',extensions:{persistedQuery:{sha256Hash:'x'}}})}).catch(()=>{})`),
};

describe.skipIf(!AB_BIN)('roads out of a read-only browser', () => {
  const priv = privateAgentBrowserEnv();
  const made: Array<{ session: string; driver: ReturnType<typeof createAgentBrowserDriver> }> = [];
  const hits: string[] = [];
  let server: http.Server; let origin = ''; let s: SessionService;
  beforeAll(async () => {
    server = http.createServer((req, res) => {
      const path = (req.url ?? '/').split('?')[0]!;
      if (req.method !== 'GET' || path.startsWith('/w/')) hits.push(`${req.method} ${path}${req.headers['x-http-method-override'] ? ' override=' + String(req.headers['x-http-method-override']) : ''}`);
      if (path === '/worker.js') return void res.writeHead(200, { 'content-type': 'text/javascript' }).end(`fetch('/w/worker',{method:'POST'})`);
      if (path === '/shared.js') return void res.writeHead(200, { 'content-type': 'text/javascript' }).end(`fetch('/w/sharedworker',{method:'POST'})`);
      const body = path === '/closer' ? `<a id="a" href="#x" ping="/w/pingclose">x</a><script>a.click();window.close()</script>` : path === '/popped' ? `<script>fetch('/w/popup',{method:'POST'}).catch(()=>{})</script>` : path === '/listed' ? LISTED : ROADS[path.slice(1)] ?? '';
      res.writeHead(200, { 'content-type': 'text/html' }).end(`<!doctype html><title>t</title><body><h1>Page</h1>${body}</body>`);
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    origin = `http://localhost:${String((server.address() as AddressInfo).port)}`;
    s = new SessionService({ keyType: 'customer', env: priv.env, secrets: storeFor([], {}),
      createDriver: (session, o) => { const driver = createAgentBrowserDriver(session, { binary: AB_BIN!, env: o.env, initScript: o.initScript }); made.push({ session, driver }); return driver; } });
    const held = await s.hold(sessionJob(origin, (j) => { j['safety'].rules.readCalls = [{ method: 'POST', path: '^/w/search$' }]; }));
    expect(held.ok ? '' : held.message).toBe('');
    await done(s, 'open');
  }, 90_000);
  afterAll(async () => {
    await s.shutdown();
    for (const m of made) await closeBrowser(m.driver, { session: m.session, dir: priv.dir });
    server.closeAllConnections(); await new Promise<void>((r) => server.close(() => r())); priv.cleanup();
  }, 60_000);

  it.each(Object.keys(ROADS))('%s sends no write', async (road) => {
    hits.length = 0;
    const a = await done(s, 'execute', { steps: [{ event: { kind: 'navigate', payload: `/${road}` } }] });
    await sleep(1500);
    const o = a.outcomes[0]!;
    expect(hits).toEqual([]);
    // A write that came after the step was over fails the next one.
    const told = o.status === 'fail' ? o : (await done(s, 'execute', { steps: [{ event: { kind: 'navigate', payload: '/' } }] })).outcomes[0]!;
    if (NOT_STARTED.has(road)) { expect(o.status).toBe('pass'); return; } // no worker ran, so nothing was asked for
    // A tab with no address of its own is also off the app, and that is said first.
    expect([told.status, told.reason]).toEqual(['fail', expect.stringMatching(/^popup(blank|form)$/.test(road) ? /read-only|left this environment/ : /read-only/)]);
  }, 60_000);

  it('a listed read call still goes through, and its step passes', async () => {
    hits.length = 0;
    const a = await done(s, 'execute', { steps: [{ event: { kind: 'navigate', payload: '/listed' } }] });
    expect(hits).toEqual(['POST /w/search']);
    expect([a.outcomes[0]!.status, a.outcomes[0]!.reason]).toEqual(['pass', undefined]);
  }, 60_000);
});
