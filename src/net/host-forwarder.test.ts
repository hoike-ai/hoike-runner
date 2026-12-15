import http from 'node:http';
import net, { type AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { startNetworkFence } from '../session/network-fence.js';
import { NOT_REACHABLE, gatewayOf, hostPortsOf, inContainer, startHostForwarder, type HostForwarderOptions } from './host-forwarder.js';

// "The computer" here is this machine's loopback, on another port than the container's `localhost`: the two are the same machine, so the ports tell them apart.

const closers: Array<() => Promise<void>> = [];
afterEach(async () => { for (const c of closers.splice(0)) await c(); });

async function app(): Promise<{ port: number; hosts: string[] }> {
  const hosts: string[] = [];
  const s = http.createServer((req, res) => { hosts.push(req.headers.host ?? ''); res.end('the app'); });
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
  closers.push(async () => { s.closeAllConnections(); await new Promise<void>((r) => s.close(() => r())); });
  return { port: (s.address() as AddressInfo).port, hosts };
}
async function freePort(): Promise<number> {
  const s = net.createServer();
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
  const { port } = s.address() as AddressInfo;
  await new Promise<void>((r) => s.close(() => r()));
  return port;
}
async function forwarder(o: Partial<HostForwarderOptions>) {
  const f = await startHostForwarder({ ports: [], lookup: async (h) => (h === 'host.docker.internal' ? [{ address: '127.0.0.1', family: 4 }] : []), routes: () => '', ...o });
  closers.push(() => f.close());
  return f;
}
const get = (o: http.RequestOptions): Promise<{ status: number; body: string }> => new Promise((done, fail) => {
  http.get({ agent: false, ...o }, (r) => { let body = ''; r.on('data', (d: Buffer) => { body += d.toString(); }).on('end', () => done({ status: r.statusCode ?? 0, body })); }).on('error', fail);
});

describe('settings', () => {
  it('reads the ports (default 3000), whether this is a container, and the way out of it', () => {
    expect(hostPortsOf({})).toEqual([3000]);
    expect(hostPortsOf({ HOIKE_HOST_PORTS: '3000, 5173,3000' })).toEqual([3000, 5173]);
    for (const bad of ['0', '70000', 'abc', '3000-3010', ',']) expect(() => hostPortsOf({ HOIKE_HOST_PORTS: bad }), bad).toThrow(/HOIKE_HOST_PORTS/);
    expect(inContainer({ HOIKE_IN_CONTAINER: '1' })).toBe(true);
    expect(inContainer({})).toBe(false);
    expect(gatewayOf('Iface\tDestination\tGateway\neth0\t00000000\t010011AC\t0003\neth0\t000011AC\t00000000\t0001\n')).toBe('172.17.0.1');
  });
});

describe('the forwarder', () => {
  it('passes localhost on, over IPv4 and IPv6, and the app still sees localhost', async () => {
    const a = await app();
    const port = await freePort();
    await forwarder({ ports: [port], portOnHost: () => a.port });
    for (const host of ['127.0.0.1', '::1']) expect((await get({ host, port, headers: { host: `localhost:${String(port)}` } })).body).toBe('the app');
    expect(a.hosts).toEqual([`localhost:${String(port)}`, `localhost:${String(port)}`]);
  });

  it('says why an app is not reachable', async () => {
    const a = await app();
    const [port, dead] = [await freePort(), await freePort()];
    const f = await forwarder({ ports: [port], portOnHost: () => a.port });
    expect(await f.unreachable(`http://localhost:${String(port)}/x`)).toBeUndefined();
    expect(await f.unreachable('https://staging.books.test/')).toBeUndefined(); // not its business
    expect(await f.unreachable('http://localhost:5173/')).toContain(`HOIKE_HOST_PORTS=${String(port)},5173`);
    expect(await f.unreachable('http://host.docker.internal:3000/')).toContain('Use http://localhost:3000');
    const refused = await forwarder({ ports: [await freePort()], portOnHost: () => dead });
    expect(await refused.unreachable(`http://localhost:${String([...refused.ports][0])}/`)).toBe(NOT_REACHABLE);
    expect(NOT_REACHABLE).toContain('`--host 127.0.0.1` (or `0.0.0.0`)');
    const lost = await forwarder({ ports: [await freePort()], lookup: async () => [] });
    expect(await lost.unreachable(`http://localhost:${String([...lost.ports][0])}/`)).toContain('--add-host=host.docker.internal:host-gateway');
  });

  it('does not start when a port is taken', async () => {
    const a = await app();
    await expect(startHostForwarder({ ports: [a.port], lookup: async () => [], routes: () => '' })).rejects.toThrow(/could not be opened/);
  });
});

describe('what a browser in the container can reach', () => {
  it('reaches localhost on the listed ports, and nothing else of the computer, whatever the target says', async () => {
    const a = await app();
    const other = await app();
    const port = await freePort();
    const host = await forwarder({ ports: [port], portOnHost: () => a.port, routes: () => 'x\neth0\t00000000\t010011AC\t0003\n', lookup: async (h) => (h === 'host.docker.internal' ? [{ address: '192.168.5.2', family: 4 }] : []) });
    const passing = await forwarder({ ports: [await freePort()], portOnHost: () => a.port });
    const listed = [...passing.ports][0]!;
    const names: Record<string, string> = { 'rebind.test': '127.0.0.1', 'sneaky.test': '192.168.5.2', 'neighbor.test': '172.17.0.9' };
    const start = async (h: typeof host, origins: string[]) => {
      const f = await startNetworkFence({ origins, productionHosts: [], host: h, lookup: async (n) => [{ address: names[n] ?? '203.0.113.1', family: 4 }] });
      closers.push(() => f.close());
      const p = new URL(f.url);
      return (url: string) => get({ host: p.hostname, port: p.port, path: url });
    };
    const ask = await start(passing, [`http://localhost:${String(listed)}`]);
    expect(await ask(`http://localhost:${String(listed)}/`)).toEqual({ status: 200, body: 'the app' });
    for (const url of [`http://localhost:${String(other.port)}/`, `http://127.0.0.1:${String(other.port)}/`, `http://[::1]:${String(other.port)}/`, `http://rebind.test:${String(other.port)}/`, 'http://host.docker.internal:5432/', 'http://neighbor.test/']) {
      expect((await ask(url)).status, url).toBe(403);
    }
    // Even named as the target itself.
    const asked = await start(host, [`http://localhost:${String(other.port)}`, 'http://host.docker.internal:5432', 'http://192.168.5.2:5432', 'http://sneaky.test:5432', 'http://172.17.0.1:22']);
    for (const url of [`http://localhost:${String(other.port)}/`, 'http://host.docker.internal:5432/', 'http://192.168.5.2:5432/', 'http://sneaky.test:5432/', 'http://172.17.0.1:22/']) {
      const r = await asked(url);
      expect([url, r.status, /computer/.test(r.body)]).toEqual([url, 403, true]);
    }
    expect(other.hosts).toEqual([]);
  });

  it('an app that listens on only one of localhost\'s two addresses is found (no container)', async () => {
    const s = http.createServer((_q, r) => r.end('six'));
    await new Promise<void>((r) => s.listen(0, '::1', r));
    closers.push(async () => { s.closeAllConnections(); await new Promise<void>((r) => s.close(() => r())); });
    const { port } = s.address() as AddressInfo;
    const f = await startNetworkFence({ origins: [`http://localhost:${String(port)}`], productionHosts: [] });
    closers.push(() => f.close());
    const p = new URL(f.url);
    expect((await get({ host: p.hostname, port: p.port, path: `http://localhost:${String(port)}/` })).body).toBe('six');
  });
});
