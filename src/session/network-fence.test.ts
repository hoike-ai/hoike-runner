import http from 'node:http';
import net, { type AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { startNetworkFence, type NetworkFence, type NetworkFenceOptions } from './network-fence.js';

// The session's proxy by itself, asked as a browser asks one. Nothing leaves 127.0.0.1.

const closers: Array<() => Promise<void>> = [];
afterEach(async () => { for (const c of closers.splice(0)) await c(); });

async function site(hits: string[] = []): Promise<{ port: number; hits: string[] }> {
  const s = http.createServer((req, res) => { hits.push(`${req.method ?? ''} ${req.headers.host ?? ''}${req.url ?? ''}`); req.resume(); res.writeHead(200, [['set-cookie', 'a=1'], ['set-cookie', 'b=2']].flat()).end('hello'); });
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
  closers.push(async () => { s.closeAllConnections(); await new Promise<void>((r) => s.close(() => r())); });
  return { port: (s.address() as AddressInfo).port, hits };
}
async function fence(o: Partial<NetworkFenceOptions> = {}): Promise<NetworkFence> {
  const f = await startNetworkFence({ origins: [], productionHosts: [], lookup: async () => [{ address: '127.0.0.1', family: 4 }], ...o });
  closers.push(() => f.close());
  return f;
}
const ask = (f: NetworkFence, url: string, method = 'GET'): Promise<{ status: number; body: string; cookies: string[] }> => new Promise((done, fail) => {
  const p = new URL(f.url);
  http.request({ host: p.hostname, port: p.port, path: url, method, agent: false }, (r) => {
    let body = '';
    r.on('data', (d: Buffer) => { body += d.toString(); }).on('end', () => done({ status: r.statusCode ?? 0, body, cookies: r.headers['set-cookie'] ?? [] }));
  }).on('error', fail).end();
});
const tunnel = (f: NetworkFence, authority: string): Promise<number> => new Promise((done, fail) => {
  const p = new URL(f.url);
  const s = net.connect(Number(p.port), p.hostname, () => s.write(`CONNECT ${authority} HTTP/1.1\r\nhost: ${authority}\r\n\r\n`));
  s.once('data', (d) => { s.destroy(); done(Number(/^HTTP\/1\.1 (\d+)/.exec(d.toString())?.[1])); }).on('error', fail);
});

describe('the network of a session', () => {
  it('passes the target through, and lets the app\'s other origins in only until it is frozen', async () => {
    const a = await site();
    const f = await fence({ origins: [`http://app.test:${String(a.port)}`] });
    expect(await ask(f, `http://app.test:${String(a.port)}/x?y=1`)).toEqual({ status: 200, body: 'hello', cookies: ['a=1', 'b=2'] });
    expect((await ask(f, `http://cdn.test:${String(a.port)}/`)).status).toBe(200);
    f.freeze();
    expect((await ask(f, `http://app.test:${String(a.port)}/again`)).status).toBe(200);
    expect((await ask(f, `http://cdn.test:${String(a.port)}/again`)).status).toBe(200);
    expect((await ask(f, `http://evil.test:${String(a.port)}/?stolen=1`, 'POST')).status).toBe(403);
    expect(await tunnel(f, `evil.test:${String(a.port)}`)).toBe(403);
    expect(await tunnel(f, `cdn.test:${String(a.port)}`)).toBe(200);
    expect(a.hits.join(' ')).not.toContain('evil');
    const refused = f.takeRefused();
    expect(refused[0]).toEqual({ address: `http://evil.test:${String(a.port)}`, why: expect.stringContaining('outside the target') }); // never the path or the query
    expect(f.takeRefused()).toEqual([]);
  });

  it('never reaches a production host, however it is written, even as an allowed origin', async () => {
    const a = await site();
    const f = await fence({ origins: ['http://live.test'], productionHosts: ['Live.test'] });
    for (const host of ['live.test', 'LIVE.test', 'live.test.']) {
      expect((await ask(f, `http://${host}:${String(a.port)}/`)).status).toBe(403);
      expect(await tunnel(f, `${host}:443`)).toBe(403);
    }
    expect(a.hits).toEqual([]);
  });

  it('never reaches a production host or a site marked live in another spelling, and remembers what it refused', async () => {
    const a = await site();
    for (const [host, spellings] of [['localhost', ['127.0.0.1', '[::1]', 'app.localhost', '[::ffff:7f00:1]']], ['203.0.113.5', ['203.0.113.5', '[::ffff:cb00:7105]']]] as const) {
      for (const [o, why] of [[{ productionHosts: [host] }, 'production host'], [{ liveHosts: [host] }, 'marked as a live site']] as const) {
        const f = await fence({ origins: ['http://app.test'], ...o });
        for (const s of spellings) {
          expect((await ask(f, `http://${s}:${String(a.port)}/order`, 'POST')).status, s).toBe(403);
          expect(await tunnel(f, `${s}:443`), s).toBe(403);
          expect(f.hasRefused(`http://${s}:${String(a.port)}/order`), s).toBe(true);
        }
        expect(f.takeRefused()[0]!.why).toContain(why);
        expect(f.hasRefused(`http://${spellings[0]}:${String(a.port)}/other`)).toBe(true); // asking what was refused forgets nothing
        expect(f.hasRefused('http://app.test/')).toBe(false);
      }
    }
    expect(a.hits).toEqual([]);
  });

  it('keeps a public app off private addresses, by what the name answers, and everybody off link-local ones', async () => {
    const a = await site();
    const lookup = async (host: string) => [{ address: host === 'app.test' ? '93.184.216.34' : host === 'meta.test' ? '169.254.169.254' : '127.0.0.1', family: 4 }];
    const f = await fence({ origins: ['https://app.test'], lookup });
    expect((await ask(f, `http://rebound.test:${String(a.port)}/`)).status).toBe(403);
    expect((await ask(f, `http://127.0.0.1:${String(a.port)}/`)).status).toBe(403);
    const inside = await fence({ origins: [`http://127.0.0.1:${String(a.port)}`, 'http://169.254.169.254'], lookup });
    for (const url of ['http://169.254.169.254/latest/meta-data', 'http://meta.test/']) expect((await ask(inside, url)).status).toBe(403);
    expect(a.hits).toEqual([]);
  });

  it('goes on through the deployment\'s own proxy, and takes its refusal', async () => {
    const seen: string[] = [];
    const up = http.createServer((req, res) => { seen.push(req.url ?? ''); res.end('from upstream'); });
    up.on('connect', (req, s) => { seen.push(`CONNECT ${req.url ?? ''}`); s.end(req.url === 'ok.test:443' ? 'HTTP/1.1 200 OK\r\n\r\n' : 'HTTP/1.1 403 Forbidden\r\n\r\n'); });
    await new Promise<void>((r) => up.listen(0, '127.0.0.1', r));
    closers.push(async () => { up.closeAllConnections(); await new Promise<void>((r) => up.close(() => r())); });
    const f = await fence({ upstream: `http://127.0.0.1:${String((up.address() as AddressInfo).port)}`, productionHosts: ['live.test'], lookup: async () => { throw new Error('the upstream resolves names'); } });
    expect((await ask(f, 'http://app.test/a?b')).body).toBe('from upstream');
    expect([await tunnel(f, 'ok.test:443'), await tunnel(f, 'no.test:443'), await tunnel(f, 'live.test:443')]).toEqual([200, 403, 403]);
    expect(seen).toEqual(['http://app.test/a?b', 'CONNECT ok.test:443', 'CONNECT no.test:443']);
    await expect(startNetworkFence({ origins: [], productionHosts: [], upstream: 'socks5://x:1' })).rejects.toThrow(/http/);
  });

  // One 503 of the customer's own egress proxy hid every later write to that host.
  it('forgets a refusal once a connection to that host succeeds, and a refusal after one hides nothing', async () => {
    const answers = [503, 200, 503];
    const up = http.createServer();
    up.on('connect', (_req, s) => { s.end(`HTTP/1.1 ${String(answers.shift())} x\r\n\r\n`); });
    await new Promise<void>((r) => up.listen(0, '127.0.0.1', r));
    closers.push(async () => { up.closeAllConnections(); await new Promise<void>((r) => up.close(() => r())); });
    const f = await fence({ upstream: `http://127.0.0.1:${String((up.address() as AddressInfo).port)}` });
    expect(await tunnel(f, 'shop.test:443')).toBe(403);
    expect(f.hasRefused('https://shop.test/order')).toBe(true);
    expect(await tunnel(f, 'shop.test:443')).toBe(200);
    expect(f.hasRefused('https://shop.test/order')).toBe(false);
    expect(await tunnel(f, 'shop.test:443')).toBe(403);
    expect(f.hasRefused('https://shop.test/order')).toBe(false);
    expect(f.takeRefused()).toEqual([{ address: 'https://shop.test', why: 'the egress proxy refused it' }]);
  });

  it('is a proxy and nothing else', async () => {
    expect((await ask(await fence(), '/')).status).toBe(400);
  });
});
