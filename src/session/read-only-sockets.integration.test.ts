import { createHash } from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Duplex } from 'node:stream';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createAgentBrowserDriver } from '../medium/browser/agent-browser-driver.js';
import { AB_BIN, closeBrowser, privateAgentBrowserEnv, sleep } from '../medium/browser/real-chrome.testkit.js';
import { storeFor } from '../secrets/test-kit.js';
import { SessionService } from './service.js';
import { done, sessionJob } from './session.testkit.js';

// What a page sends through a WebSocket can write, and nobody outside the page can hold it back. So a read-only session opens none to the app, by any road, unless its path is a listed call.
//   HOIKE_AB_BIN=<agent-browser 0.45.1> npx vitest run src/session/read-only-sockets.integration.test.ts
const W = (s: string): string => `<script>window.addEventListener('load',()=>{${s}})</script>`;
const WS = `'ws://'+location.host`;
const ROADS: Record<string, string> = {
  plain: W(`new WebSocket(${WS}+'/ws/plain')`),
  constructed: W(`new (WebSocket.prototype.constructor)(${WS}+'/ws/constructed')`),
  blankframe: W(`const f=document.createElement('iframe');document.body.append(f);new f.contentWindow.WebSocket(${WS}+'/ws/blankframe')`),
  srcdoc: `<iframe srcdoc="<script>new WebSocket('ws://'+parent.location.host+'/ws/srcdoc')<\/script>"></iframe>`,
  popup: W(`window.open('/popped')`),
  named: W(`let n=0;new WebSocket({toString:()=>${WS}+(n++?'/ws/named':'/ws/listed')})`),
  stream: W(`if(window.WebSocketStream)new WebSocketStream(${WS}+'/ws/stream')`),
};

describe.skipIf(!AB_BIN)('live connections in a read-only browser', () => {
  const priv = privateAgentBrowserEnv();
  const made: Array<{ session: string; driver: ReturnType<typeof createAgentBrowserDriver> }> = [];
  const opened: string[] = [];
  const live: Duplex[] = [];
  let server: http.Server; let origin = ''; let other = ''; let s: SessionService;
  beforeAll(async () => {
    server = http.createServer((req, res) => {
      const path = (req.url ?? '/').split('?')[0]!;
      const result = `<p id="r">waiting</p><script>const say=(t)=>{r.textContent=t}</script>`;
      const body = path === '/popped' ? `<script>new WebSocket(${WS}+'/ws/popup')</script>`
        : path === '/listed' ? `${result}${W(`const w=new WebSocket(${WS}+'/ws/listed');w.onopen=()=>say('open '+(w instanceof WebSocket)+' '+WebSocket.OPEN)`)}`
        : path === '/other' ? `${result}${W(`new WebSocket('${other}/ws/other').onopen=()=>say('open')`)}`
        : path === '/refused' ? `${result}${W(`const seen=[];const w=new WebSocket(${WS}+'/ws/refused');w.onerror=()=>seen.push('error');w.addEventListener('close',(e)=>{seen.push('close '+e.code);say([w instanceof WebSocket,w.readyState,...seen].join(' '))})`)}`
        : path === '/dev' ? `${result}${W(`let said='';const w=new WebSocket(${WS}+'/','vite-hmr');w.onerror=w.onclose=()=>{said=' told'};setTimeout(()=>say('state '+w.readyState+said),500)`)}`
        : ROADS[path.slice(1)] ?? '';
      res.writeHead(200, { 'content-type': 'text/html' }).end(`<!doctype html><title>t</title><body><h1>Page</h1>${body}</body>`);
    });
    server.on('upgrade', (req, socket) => {
      opened.push(req.url ?? '');
      live.push(socket);
      const key = createHash('sha1').update(`${String(req.headers['sec-websocket-key'])}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
      socket.on('error', () => undefined);
      socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${key}\r\n\r\n`);
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const port = String((server.address() as AddressInfo).port);
    origin = `http://localhost:${port}`;
    other = `ws://127.0.0.1:${port}`;
    s = new SessionService({ keyType: 'customer', env: priv.env, secrets: storeFor([], {}),
      createDriver: (session, o) => { const driver = createAgentBrowserDriver(session, { binary: AB_BIN!, env: o.env, initScript: o.initScript }); made.push({ session, driver }); return driver; } });
    const held = await s.hold(sessionJob(origin, (j) => { j['safety'].rules.readCalls = [{ method: 'POST', path: '^/ws/listed$' }]; }));
    expect(held.ok ? '' : held.message).toBe('');
    await done(s, 'open');
  }, 90_000);
  afterAll(async () => {
    await s.shutdown();
    for (const m of made) await closeBrowser(m.driver, { session: m.session, dir: priv.dir });
    for (const x of live) x.destroy();
    server.closeAllConnections(); await new Promise<void>((r) => server.close(() => r())); priv.cleanup();
  }, 60_000);

  const opening = async (path: string, says?: string) => (await done(s, 'execute', { steps: [{ event: { kind: 'navigate', payload: path }, ...(says !== undefined ? { wait: { for: { kind: 'text', contains: says }, timeoutMs: 8000 } } : {}) }] })).outcomes[0]!;

  it.each(Object.keys(ROADS))('%s opens none, and the step does not fail', async (road) => {
    opened.length = 0;
    const o = await opening(`/${road}`);
    await sleep(1000);
    expect(opened).toEqual(road === 'named' ? ['/ws/listed'] : []); // the address the guard judged is the one that opens
    expect([o.status, o.reason]).toEqual(['pass', undefined]);
  }, 60_000);

  it('the page hears an ordinary failed connection, and the step says why', async () => {
    const o = await opening('/refused', 'true 3 error close 1006');
    expect([o.status, o.reason]).toEqual(['pass', undefined]);
    expect(JSON.stringify(o)).toContain('a live connection (WebSocket) to /ws/refused');
  }, 60_000);

  it('a development server’s own socket is left waiting, and nothing is said', async () => {
    opened.length = 0;
    const o = await opening('/dev', 'state 0');
    expect([o.status, o.reason]).toEqual(['pass', undefined]);
    expect(opened).toEqual([]);
    expect(JSON.stringify(o)).not.toContain('live connection');
  }, 60_000);

  it('a listed path opens as ever, and so does another site’s', async () => {
    opened.length = 0;
    expect((await opening('/listed', 'open true 1')).status).toBe('pass');
    expect((await opening('/other', 'open')).status).toBe('pass');
    expect(opened).toEqual(['/ws/listed', '/ws/other']);
  }, 60_000);
});
