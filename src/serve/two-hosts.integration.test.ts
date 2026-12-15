import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CONTRACT_VERSION, readOnlyRules, type Job, type JobEvent, type RunnerSettings } from '../contract/index.js';
import { createAgentBrowserDriver } from '../medium/browser/agent-browser-driver.js';
import { AB_BIN, closeBrowser, privateAgentBrowserEnv } from '../medium/browser/real-chrome.testkit.js';
import { makeExecutor } from './execute.js';

// Opt-in: a page in a real Chrome. One button posts to the test site and to a second host, through the runner's own executor.
//   HOIKE_AB_BIN=/path/to/agent-browser pnpm vitest run src/serve/two-hosts.integration.test.ts

describe.skipIf(!AB_BIN)('a writing journey whose page also calls another host, in a real browser', () => {
  const priv = privateAgentBrowserEnv();
  const made: Array<{ session: string; driver: ReturnType<typeof createAgentBrowserDriver> }> = [];
  let posts: string[] = [];
  let server: http.Server;
  let port = '';
  beforeAll(async () => {
    server = http.createServer((req, res) => {
      if (req.method === 'POST') {
        posts.push(`${(req.headers.host ?? '').replace(`:${port}`, '')}${req.url ?? ''}`);
        res.writeHead(200).end('{}');
        return;
      }
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(`<!doctype html><title>Shop</title><main><h1>Shop</h1><button onclick="Promise.allSettled([fetch('/own',{method:'POST'}),fetch('http://shop.test:${port}/order',{method:'POST',mode:'no-cors'})]).then(()=>{document.querySelector('h1').textContent='Done'})">Buy</button><form method="post" target="_blank" action="http://shop.test:${port}/order?card=1"><button>Pay</button></form><form id="r" method="post" target="_blank" action="/receipt"></form><button onclick="document.getElementById('r').submit();for(const t of [0,60,150])setTimeout(()=>fetch('/after'+t,{method:'POST'}),t)">Finish</button></main>`);
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    port = String((server.address() as AddressInfo).port);
  });
  afterAll(async () => {
    for (const m of made) await closeBrowser(m.driver, { session: m.session, dir: priv.dir });
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
    priv.cleanup();
  }, 60_000);

  const go = async (more: RunnerSettings['sites'], button = 'Buy') => {
    posts = [];
    const origin = `http://localhost:${port}`;
    const job = {
      contract: CONTRACT_VERSION, jobId: 'job_1', leaseId: 'lease_1', kind: 'journey', capture: 'light', maxSeconds: 100,
      target: { product: { id: 'p' }, environment: { id: 'e', name: 'staging', kind: 'tested' }, baseUrl: origin, baseUrls: { web: origin }, allowedOrigins: [origin], productionHosts: [] },
      signIn: { how: 'visitor', role: 'anonymous' }, safety: { writes: 'open', rules: readOnlyRules([origin]) }, browser: { device: 'Desktop' },
      work: {
        journeyId: 'j', name: 'Buy', role: 'anonymous', window: {}, templates: { fixture: {}, tag: 'hk000001' }, checks: [], pictures: [],
        steps: [{ event: { kind: 'click' }, targetName: button, locator: { role: 'button' }, ...(button === 'Buy' ? { checks: [{ kind: 'text', contains: 'Done' }] } : {}) }],
      },
    } as unknown as Job;
    const events: JobEvent[] = [];
    await makeExecutor({
      keyType: 'customer', version: '1.0.0', env: priv.env, lookup: async () => [{ address: '127.0.0.1', family: 4 }],
      settings: { sites: [{ origin, marking: 'test', unattendedWrites: true }, ...more], allowOpenWrites: false, productionHosts: [] },
      createDriver: (session, o) => {
        const driver = createAgentBrowserDriver(session, { binary: AB_BIN!, env: o.env, initScript: o.initScript, requestGuard: o.requestGuard });
        made.push({ session, driver });
        return driver;
      },
    })(job, { emit: async (e) => { events.push(e); }, signal: new AbortController().signal, lost: false, exchange: async () => ({ state: 'lost', commands: [] }) });
    return events.at(-1) as Extract<JobEvent, { type: 'finished' }>;
  };

  it('marked live, the second host gets nothing; not marked, its write is listed with its host', async () => {
    const live = await go([{ origin: 'http://shop.test', marking: 'live' }]);
    expect(posts, JSON.stringify(live)).toEqual(['localhost/own']);
    expect(live.summary.writes).toEqual([{ step: 0, method: 'POST', path: '/own', status: 200 }]);
    expect(live.summary.refused).toEqual([{ address: `http://shop.test:${port}`, why: expect.stringContaining('marked as a live site') }]);

    const listed = await go([]);
    expect([...posts].sort(), JSON.stringify(listed)).toEqual(['localhost/own', 'shop.test/order']);
    expect(listed.summary.writes).toEqual(expect.arrayContaining([expect.objectContaining({ path: '/own' }), expect.objectContaining({ host: `shop.test:${port}`, path: '/order' })]));
    expect(listed.summary.writes).toHaveLength(2);
  }, 120_000);

  it('what the first tab goes on sending after a new one opened is listed, each write once', async () => {
    const all = ['/after0', '/after150', '/after60', '/receipt'];
    const r = await go([], 'Finish');
    expect(posts.map((p) => p.replace('localhost', '')).sort(), JSON.stringify(r)).toEqual(all);
    expect(r.summary.writes?.map((w) => w.path).sort()).toEqual(all);
  }, 120_000);

  it('a form that posts into a new tab is listed with its host; to a site marked live it is refused, and the run says so', async () => {
    const listed = await go([], 'Pay');
    expect(posts, JSON.stringify(listed)).toEqual(['shop.test/order?card=1']);
    expect(listed.summary.writes).toEqual([{ step: 0, method: 'POST', host: `shop.test:${port}`, path: '/order' }]);

    const live = await go([{ origin: 'http://shop.test', marking: 'live' }], 'Pay');
    expect(posts, JSON.stringify(live)).toEqual([]);
    expect(live.summary.writes).toEqual([]);
    expect(live.summary.refused).toEqual([{ address: `http://shop.test:${port}`, why: expect.stringContaining('marked as a live site') }]);
  }, 120_000);
});
