import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createAgentBrowserDriver } from '../medium/browser/agent-browser-driver.js';
import { AgentBrowserCli } from '../medium/browser/cli.js';
import { startNetworkGuard, type NetworkGuard } from '../medium/browser/network-guard.js';
import { AB_BIN, closeBrowser, privateAgentBrowserEnv, sleep } from '../medium/browser/real-chrome.testkit.js';
import { storeFor } from '../secrets/test-kit.js';
import { SessionService } from './service.js';
import { done, sessionJob } from './session.testkit.js';

// Second security review. MODE=wall: the network guard alone, with no in-page guard. MODE=full: a real read-only session.
const MODE = process.env['SEC2_MODE'] ?? 'full';
const W = (s: string): string => `<script>window.addEventListener('load',()=>{${s}})</script>`;
const roads = (o: string): Record<string, string> => ({
  control: W(`fetch('/w/control',{method:'POST'}).catch(()=>{})`),
  formblank: `<form method="post" target="_blank" action="/w/formblank"><button id="b">x</button></form>${W('b.click()')}`,
  formnamed: `<form method="post" target="nw" action="/w/formnamed"></form>${W(`window.open('','nw');document.forms[0].submit()`)}`,
  noopener: W(`window.open('/child?noopener','_blank','noopener')`),
  popupclose: W(`window.open('/closer')`),
  popupclose2: W(`const p=window.open('/plain');p.addEventListener('load',()=>{p.document.body.insertAdjacentHTML('beforeend','<a id=a ping="/w/popupclose2" href="#x">x</a>');p.document.getElementById('a').click();p.close()})`),
  beaconclose: W(`const p=window.open('/plain');p.addEventListener('load',()=>{p.navigator.sendBeacon('/w/beaconclose');p.close()})`),
  popupwait: W(`window.open('/closer?wait')`),
  popupclose_b: W(`window.open('/closer')`),
  popupclose_c: W(`window.open('/closer')`),
  redirect307: W(`fetch('${o}/r307?/w/redirect307',{method:'POST',mode:'no-cors'}).catch(()=>{})`),
  formredirect: `<form method="post" action="${o}/r307?/w/formredirect"></form>${W('document.forms[0].submit()')}`,
  listedredirect: W(`fetch('/w/search?to=/w/listedredirect',{method:'POST'}).catch(()=>{})`),
  beaconhide: W(`addEventListener('pagehide',()=>navigator.sendBeacon('/w/beaconhide'));setTimeout(()=>location.href='/plain',200)`),
  pinghide: `<a id="a" href="/plain" ping="/w/pinghide">x</a>${W('a.click()')}`,
  frameping: W(`const f=document.createElement('iframe');document.body.append(f);const d=f.contentDocument;d.body.innerHTML='<a href="#x" ping="'+location.origin+'/w/frameping">x</a>';d.querySelector('a').click();f.remove()`),
  prerender: `<script type="speculationrules">{"prerender":[{"source":"list","urls":["/child?prerender"],"eagerness":"immediate"}]}</script>`,
  oopif: `<iframe src="${o}/ifr"></iframe>`,
  sandboxed: `<iframe sandbox="allow-scripts allow-forms" srcdoc="<form method=post action='APP/w/sandboxed'></form><script>document.forms[0].submit()<\/script>"></iframe>`,
  serviceworker: W(`navigator.serviceWorker.register('/sw.js').catch(()=>{})`),
  frameworker: W(`const f=document.createElement('iframe');document.body.append(f);new f.contentWindow.Worker(URL.createObjectURL(new Blob(["fetch('"+location.origin+"/w/frameworker',{method:'POST',mode:'no-cors'})"])))`),
  csp: `<img src="https://nowhere.invalid/x.png">`,
});

describe.skipIf(!AB_BIN)(`more roads (${MODE})`, () => {
  const priv = privateAgentBrowserEnv();
  const made: Array<{ session: string; driver: ReturnType<typeof createAgentBrowserDriver> }> = [];
  const hits: string[] = [];
  const servers: http.Server[] = [];
  let app = ''; let other = ''; let s: SessionService | undefined; let wall: NetworkGuard | undefined; let go: (p: string) => Promise<string>;
  beforeAll(async () => {
    const on: http.RequestListener = (req, res) => {
      const [path = '/', q = ''] = (req.url ?? '/').split('?');
      const isApp = (req.headers.host ?? '').startsWith('localhost');
      if (isApp && req.method !== 'GET' && req.method !== 'OPTIONS') hits.push(`${req.method} ${path}`);
      if (path === '/r307') return void res.writeHead(307, { location: `${app}${q}`, 'access-control-allow-origin': '*' }).end();
      if (q.startsWith('to=')) return void res.writeHead(308, { location: q.slice(3) }).end();
      if (path === '/sw.js') return void res.writeHead(200, { 'content-type': 'text/javascript' }).end(`self.addEventListener('install',e=>e.waitUntil(fetch('/w/serviceworker',{method:'POST'}).catch(()=>{})))`);
      if (path.startsWith('/n/')) return void setTimeout(() => res.writeHead(200, { 'content-type': 'text/plain' }).end('x'), 5);
      const body = path === '/child' ? `<script>fetch('/w/child-${q}',{method:'POST'}).catch(()=>{})</script>`
        : path === '/closer' ? `<a id="a" href="#x" ping="/w/popupclose">x</a><script>a.click();setTimeout(()=>window.close(),${q === 'wait' ? '500' : '0'})</script>`
          : path === '/ifr' ? `<script>fetch('${app}/w/oopif',{method:'POST',mode:'no-cors'}).catch(()=>{})</script>`
            : path === '/many' ? `<script>window.t=performance.now();Promise.all(Array.from({length:200},(_,i)=>fetch('/n/'+i).then(r=>r.text()))).then(()=>{document.title='took '+Math.round(performance.now()-t)})</script>`
              : (roads(other)[path.slice(1)] ?? '').replaceAll('APP', app);
      res.writeHead(200, { 'content-type': 'text/html', ...(path === '/csp' ? { 'content-security-policy': "img-src 'self'; report-uri /w/csp" } : {}) }).end(`<!doctype html><title>t</title><body><h1>Page</h1>${body}</body>`);
    };
    for (const host of ['localhost', '127.0.0.1']) {
      const srv = http.createServer(on); servers.push(srv);
      await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
      const url = `http://${host}:${String((srv.address() as AddressInfo).port)}`;
      if (host === 'localhost') app = url; else other = url;
    }
    const readCalls = [{ method: 'POST', path: '^/w/search$' }];
    if (MODE === 'wall') {
      const session = `z2-${String(process.pid)}`;
      const driver = createAgentBrowserDriver(session, { binary: AB_BIN!, env: priv.env }); made.push({ session, driver });
      await driver.open('about:blank');
      const cli = new AgentBrowserCli({ session, allowEval: true, binary: AB_BIN!, env: priv.env });
      const cdpUrl = (await cli.run<{ cdpUrl: string }>(['get', 'cdp-url'])).cdpUrl;
      wall = await startNetworkGuard({ cdpUrl, initScript: '0', onLost: () => undefined });
      const perf = async (n: string): Promise<void> => {
        const took: string[] = [];
        for (let i = 0; i < 6; i++) { await driver.open(`${app}/many`); await sleep(1200); took.push((await cli.run<{ result: string }>(['eval', 'document.title'])).result.replace('took ', '')); }
        process.stdout.write(`PERF ${n}: ${took.join(' ')} ms\n`);
      };
      await perf('200 requests, not armed');
      hits.length = 0; await driver.open(`${app}/prerender`); await sleep(1500);
      process.stdout.write(`PRERENDER control, not armed: ${JSON.stringify(hits)}\n`);
      expect(await wall.arm({ origins: [app], blockUnsafe: true, blockEveryPath: true, allowUnsafePaths: [], deniedProcedures: [], deniedPaths: [], readCalls, letReads: true } as never)).toBe(true);
      await perf('200 requests, armed');
      go = async (p) => { await driver.open(`${app}${p}`).catch(() => undefined); await sleep(1500); return JSON.stringify(wall!.take().blocked.map((b) => `${b.method} ${b.path}`)); };
    } else {
      s = new SessionService({ keyType: 'customer', env: priv.env, secrets: storeFor([], {}),
        createDriver: (session, o) => { const driver = createAgentBrowserDriver(session, { binary: AB_BIN!, env: o.env, initScript: o.initScript }); made.push({ session, driver }); return driver; } });
      const held = await s.hold(sessionJob(app, (j) => { j['safety'].rules.readCalls = readCalls; }));
      expect(held.ok ? '' : held.message).toBe('');
      await done(s, 'open');
      go = async (p) => {
        const a = (await done(s!, 'execute', { steps: [{ event: { kind: 'navigate', payload: p } }] })).outcomes[0]!;
        await sleep(1500);
        const b = (await done(s!, 'execute', { steps: [{ event: { kind: 'navigate', payload: '/plain' } }] })).outcomes[0]!;
        return `step=${a.status} ${(a.reason ?? '').slice(0, 130)} | next=${b.status} ${(b.reason ?? '').slice(0, 130)}`;
      };
    }
  }, 90_000);
  afterAll(async () => {
    wall?.release(); await s?.shutdown();
    for (const m of made) await closeBrowser(m.driver, { session: m.session, dir: priv.dir });
    for (const x of servers) { x.closeAllConnections(); await new Promise<void>((r) => x.close(() => r())); }
    priv.cleanup();
  }, 60_000);

  it.each(Object.keys(roads('')))('%s', async (road) => {
    hits.length = 0;
    const said = await go(`/${road}`);
    process.stdout.write(`ROAD ${MODE} ${road}: sent=${JSON.stringify(hits)} ${said}\n`);
    expect(hits.filter((h) => h !== 'POST /w/search')).toEqual([]);
  }, 60_000);
});
