import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createAgentBrowserDriver } from '../medium/browser/agent-browser-driver.js';
import { AB_BIN, closeBrowser, privateAgentBrowserEnv, sleep } from '../medium/browser/real-chrome.testkit.js';
import { storeFor } from '../secrets/test-kit.js';
import { SessionService } from './service.js';
import { send, sessionJob } from './session.testkit.js';

// Ordinary read-only pages: none may fail, hang or lose its content because frames are held and Page is enabled on our second connection.
const X = 'http://127.0.0.1:PORT';
const PAGES: Record<string, string> = {
  popcross: `<script>onload=()=>{window.open('/f/withx')}</script>`,
  opener: `<script>onload=()=>{window.open('about:blank').document.write('<iframe src="${X}/f/ok"></iframe>')}</script>`,
  leaveframe: `<iframe src="${X}/f/leave"></iframe>`,
  plain: `<p>hello</p>`,
  cross: `<iframe src="${X}/f/ok"></iframe>`,
  refused: `<iframe src="${X}/f/deny"></iframe>`,
  noconnect: `<iframe src="http://127.0.0.1:1/x"></iframe>`,
  nocontent: `<iframe src="${X}/f/204"></iframe>`,
  svg: `<iframe src="${X}/f/svg"></iframe>`,
  json: `<iframe src="${X}/f/json"></iframe>`,
  pdf: `<iframe src="${X}/f/pdf"></iframe>`,
  churn: `<script>let n=0;const t=setInterval(()=>{const f=document.createElement('iframe');f.src='${X}/f/ok?'+n;document.body.append(f);setTimeout(()=>f.remove(),n*7);if(++n>25)clearInterval(t)},25)</script>`,
  hop: `<iframe id=a src="/f/ok"></iframe><script>const u=['${X}/f/ok','/f/ok','${X}/f/ok?2','about:blank','${X}/f/ok?3'];let i=0;setInterval(()=>{if(i<u.length)a.src=u[i++]},150)</script>`,
  nested: `<iframe src="${X}/f/nest"></iframe>`,
  many: Array.from({ length: 30 }, (_, i) => `<iframe src="${X}/f/ok?${i}"></iframe>`).join(''),
  sandboxed: `<iframe sandbox src="${X}/f/ok"></iframe><iframe sandbox="allow-scripts allow-same-origin" src="${X}/f/ok"></iframe>`,
  slowframe: `<iframe src="${X}/f/slow"></iframe>`,
  objectel: `<object data="${X}/f/ok" type="text/html"></object><embed src="${X}/f/ok">`,
  worker: `<p id=w>none</p><script>try{const k=new Worker('/f/w.js');k.onerror=()=>w.textContent='worker error';}catch(e){w.textContent='threw'}</script>`,
  framealert: `<iframe src="${X}/f/alert"></iframe>`,
  frameconfirm: `<iframe src="${X}/f/confirm"></iframe>`,
  popup: `<script>onload=()=>{window.open('${''}/f/pop')}</script>`,
};
describe.skipIf(!AB_BIN)('read-only pages with frames', () => {
  const priv = privateAgentBrowserEnv();
  const made: Array<{ session: string; driver: ReturnType<typeof createAgentBrowserDriver> }> = [];
  let server: http.Server; let s: SessionService; let port = '';
  beforeAll(async () => {
    server = http.createServer((req, res) => {
      const p = (req.url ?? '/').split('?')[0]!;
      const html = (b: string, h: Record<string, string> = {}): void => void res.writeHead(200, { 'content-type': 'text/html', ...h }).end(`<!doctype html><title>t</title><body><h1>Page</h1>${b.replaceAll('PORT', port)}</body>`);
      if (p === '/f/deny') return html('x', { 'x-frame-options': 'DENY' });
      if (p === '/f/204') return void res.writeHead(204).end();
      if (p === '/f/svg') return void res.writeHead(200, { 'content-type': 'image/svg+xml' }).end('<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><rect width="10" height="10"/></svg>');
      if (p === '/f/json') return void res.writeHead(200, { 'content-type': 'application/json' }).end('{"a":1}');
      if (p === '/f/pdf') return void res.writeHead(200, { 'content-type': 'application/pdf' }).end('%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj 2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj 3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 100 100]>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF');
      if (p === '/f/w.js') return void res.writeHead(200, { 'content-type': 'text/javascript' }).end('postMessage(1)');
      if (p === '/f/slow') return void setTimeout(() => html('<p>slow frame here</p>'), 6000);
      if (p === '/f/nest') return html(`<iframe src="http://localhost:PORT/f/ok"></iframe>`);
      if (p === '/f/alert') return html(`<script>alert('hi')</script><p>after alert</p>`);
      if (p === '/f/confirm') return html(`<script>document.title=String(confirm('hi'))</script><p>after confirm</p>`);
      if (p === '/f/withx') return html(`<iframe src="${X}/f/ok"></iframe>`);
      if (p === '/f/leave') return html(`<script>onbeforeunload=e=>{e.preventDefault();e.returnValue='x'}</script>`);
      if (p === '/f/pop') return html(`<button onclick="location.href='/plain'">Leave</button><script>onbeforeunload=e=>{e.preventDefault();e.returnValue='x'}</script>`);
      if (p.startsWith('/f/')) return html('<p>frame body</p>');
      html(PAGES[p.slice(1)] ?? '');
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    port = String((server.address() as AddressInfo).port);
    s = new SessionService({ keyType: 'customer', env: priv.env, secrets: storeFor([], {}),
      createDriver: (session, o) => { const driver = createAgentBrowserDriver(session, { binary: AB_BIN!, env: o.env, initScript: o.initScript }); made.push({ session, driver }); return driver; } });
    const held = await s.hold(sessionJob(`http://localhost:${port}`)); expect(held.ok ? '' : held.message).toBe('');
    await send(s, 'open');
  }, 90_000);
  afterAll(async () => { await s.shutdown(); for (const m of made) await closeBrowser(m.driver, { session: m.session, dir: priv.dir }); server.closeAllConnections(); await new Promise<void>((r) => server.close(() => r())); priv.cleanup(); }, 60_000);
  const step = async (_label: string, st: Record<string, unknown>): Promise<any> => {
    const a = await send(s, 'execute', { steps: [st] }) as any; const o = a.ok ? a.outcomes[0] : { status: a.code, reason: a.message };
    return o;
  };
  const nav = (p: string) => ({ event: { kind: 'navigate', payload: p } });
  it.each(Object.keys(PAGES))('%s', async (name) => {
    const o = await step(name, nav(`/${name}`));
    await sleep(700);
    const next = await step(`${name} +wait`, { event: { kind: 'wait' }, wait: { for: { kind: 'text', contains: 'Page' }, timeoutMs: 8000 } });
    expect([o.status, next.status]).toEqual(['pass', 'pass']);
  }, 90_000);
  it('back and forward over pages with frames of another site', async () => {
    const all: any[] = [];
    all.push(await step('bf cross', nav('/cross')), await step('bf plain', nav('/plain')));
    for (const k of ['back', 'forward', 'back', 'forward']) { all.push(await step(`bf ${k}`, { event: { kind: k } })); await sleep(400); }
    expect(all.map((o) => o.status)).toEqual(all.map(() => 'pass'));
  }, 90_000);
  it('a popup with a leave question that was clicked in does not hang', async () => {
    await step('pop open', nav('/popup')); await sleep(800);
    await step('pop list', { event: { kind: 'raw', payload: ['tab', 'list'] } }); await step('pop tab', { event: { kind: 'raw', payload: ['tab', 't2'] } });
    const o = await step('pop leave', { event: { kind: 'click' }, targetName: 'Leave', locator: { role: 'button' } });
    await sleep(500);
    const n = await step('pop after', nav('/plain'));
    expect(n.status).toBe('pass'); void o;
  }, 90_000);
});
