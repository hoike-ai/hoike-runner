import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createAgentBrowserDriver } from '../medium/browser/agent-browser-driver.js';
import { AB_BIN, closeBrowser, privateAgentBrowserEnv, sleep } from '../medium/browser/real-chrome.testkit.js';
import { storeFor } from '../secrets/test-kit.js';
import { SessionService } from './service.js';
import { send, sessionJob } from './session.testkit.js';

// A frame its own site (or the page) does not let be shown runs nothing, so a read-only step on that page passes.
const X = 'http://127.0.0.1:PORT';
const PAGES: Record<string, { body: string; csp?: string }> = {
  'x-frame-options deny': { body: `<iframe src="${X}/f/xfo"></iframe>` },
  'x-frame-options sameorigin': { body: `<iframe src="${X}/f/same"></iframe>` },
  'frame-ancestors none': { body: `<iframe src="${X}/f/anc"></iframe>` },
  'own site denies': { body: `<iframe src="/f/xfo"></iframe>` },
  'frame-src of the page': { body: `<iframe src="${X}/f/ok"></iframe>`, csp: `frame-src 'none'` },
  'redirect to a denying page': { body: `<iframe src="${X}/f/redir"></iframe>` },
  'a frame that is shown': { body: `<iframe src="${X}/f/ok"></iframe>` },
};
describe.skipIf(!AB_BIN)('a read-only page with a frame that may not be shown', () => {
  const priv = privateAgentBrowserEnv();
  const made: Array<{ session: string; driver: ReturnType<typeof createAgentBrowserDriver> }> = [];
  let server: http.Server; let s: SessionService; let port = '';
  beforeAll(async () => {
    const names = Object.keys(PAGES);
    server = http.createServer((req, res) => {
      const p = (req.url ?? '/').split('?')[0]!;
      const html = (b: string, h: Record<string, string> = {}): void => void res.writeHead(200, { 'content-type': 'text/html', ...h }).end(`<!doctype html><title>t</title><body><h1>Page</h1>${b.replaceAll('PORT', port)}</body>`);
      if (p === '/f/xfo') return html('x', { 'x-frame-options': 'DENY' });
      if (p === '/f/same') return html('x', { 'x-frame-options': 'SAMEORIGIN' });
      if (p === '/f/anc') return html('x', { 'content-security-policy': "frame-ancestors 'none'" });
      if (p === '/f/redir') return void res.writeHead(302, { location: '/f/xfo' }).end();
      const page = PAGES[names[Number(p.slice(2))] ?? ''];
      html(page?.body ?? '', page?.csp !== undefined ? { 'content-security-policy': page.csp } : {});
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    port = String((server.address() as AddressInfo).port);
    s = new SessionService({ keyType: 'customer', env: priv.env, secrets: storeFor([], {}),
      createDriver: (session, o) => { const driver = createAgentBrowserDriver(session, { binary: AB_BIN!, env: o.env, initScript: o.initScript }); made.push({ session, driver }); return driver; } });
    const held = await s.hold(sessionJob(`http://localhost:${port}`)); expect(held.ok ? '' : held.message).toBe('');
    await send(s, 'open');
  }, 90_000);
  afterAll(async () => { await s.shutdown(); for (const m of made) await closeBrowser(m.driver, { session: m.session, dir: priv.dir }); server.closeAllConnections(); await new Promise<void>((r) => server.close(() => r())); priv.cleanup(); }, 60_000);
  it.each(Object.keys(PAGES).flatMap((n, i) => [1, 2, 3].map((k) => [n, i, k] as const)))('%s (%i, %i)', async (name, i, k) => {
    const a = await send(s, 'execute', { steps: [{ event: { kind: 'navigate', payload: `/p${String(i)}?${String(k)}` } }] }) as any; await sleep(300);
    expect([a.outcomes[0].status, a.outcomes[0].reason]).toEqual(['pass', undefined]);
  }, 60_000);
});
