import { lookup as dnsLookup } from 'node:dns/promises';
import { readFileSync } from 'node:fs';
import net from 'node:net';
import { hostOf } from '../contract/parts.js';
import type { LookupAll } from './public-address.js';

// `localhost` inside a container is the container, not the computer it runs on. So a customer's runner in a container listens on `localhost` itself, on the ports its owner listed
// (HOIKE_HOST_PORTS, default 3000), and passes each connection on to the same port of the computer, through `host.docker.internal`. The address bar, the cookies and the sign-in all
// stay `localhost:3000`, and the container needs no `--network host`.
//
// What else of the computer can be reached: nothing. `host.docker.internal` leads to EVERY port of it, its databases too. The wall is the browser's own network fence
// (`session/network-fence.ts`), not a firewall: the image runs as an ordinary user with no right to change the container's network (a firewall would need NET_ADMIN, which is more than
// it would save), and all a page, a script or a step can send goes through that fence already. It lets loopback through on the listed ports alone, and refuses the computer's own names
// and addresses whatever the port. The runner's own process is not fenced: it connects to Hoʻike and, here, to the listed ports.

export const DEFAULT_HOST_PORTS: readonly number[] = [3000];
export const HOST_NAME = 'host.docker.internal';
const HOST_NAMES: ReadonlySet<string> = new Set([HOST_NAME, 'gateway.docker.internal', 'docker.for.mac.localhost', 'docker.for.mac.host.internal', 'host.containers.internal']);
const CONNECT_MS = 5_000;

export const NOT_REACHABLE = 'Your app isn\'t reachable. If it listens only on `localhost`/IPv6, start it with `--host 127.0.0.1` (or `0.0.0.0`).';
const NO_HOST = 'This container can\'t find the computer it runs on. On Linux, start it with `--add-host=host.docker.internal:host-gateway`.';

/** What the fence needs to know of the computer outside the container. */
export interface HostFence {
  /** The ports of `localhost` that lead to the computer. */
  ports: ReadonlySet<number>;
  /** Is this name or address the computer itself? */
  isHost(hostOrIp: string): boolean;
}

export interface HostAccess extends HostFence {
  /** Why the app at this address cannot be reached from in here, or undefined. Only an address on `localhost` is asked about. */
  unreachable(url: string): Promise<string | undefined>;
  close(): Promise<void>;
}

export const isLoopback = (hostOrIp: string): boolean => {
  const h = hostOrIp.toLowerCase().replace(/^\[|\]$/g, '').replace(/^::ffff:(?=\d+\.)/, '');
  return /(^|\.)localhost$/.test(h) || /^127(\.\d{1,3}){3}$/.test(h) || h === '::1' || h === '::' || h === '0.0.0.0' || /^::ffff:7f/.test(h);
};

/** Is this runner in a container, and so in need of a forwarder? The image says so. */
export const inContainer = (env: NodeJS.ProcessEnv): boolean => env['HOIKE_IN_CONTAINER'] === '1';

/** HOIKE_HOST_PORTS: `3000` or `3000,5173`. Throws a plain Error that says what to write. */
export function hostPortsOf(env: NodeJS.ProcessEnv): number[] {
  const raw = env['HOIKE_HOST_PORTS']?.trim();
  if (raw === undefined || raw === '') return [...DEFAULT_HOST_PORTS];
  const ports = raw.split(',').map((p) => p.trim()).filter((p) => p !== '').map((p) => (/^\d{1,5}$/.test(p) ? Number(p) : NaN));
  if (ports.length === 0 || ports.length > 20 || ports.some((p) => !(p >= 1 && p <= 65535))) throw new Error('HOIKE_HOST_PORTS is a list of up to 20 port numbers, such as 3000,5173.');
  return [...new Set(ports)];
}

/** The container's way out, which is the computer too: the default route's address, in the kernel's own spelling. */
export function gatewayOf(routes: string): string | undefined {
  for (const line of routes.split('\n').slice(1)) {
    const [, destination, gateway] = line.trim().split(/\s+/);
    if (destination === '00000000' && gateway !== undefined && /^[0-9A-Fa-f]{8}$/.test(gateway) && gateway !== '00000000') return (gateway.match(/../g) ?? []).reverse().map((x) => String(parseInt(x, 16))).join('.');
  }
  return undefined;
}

export interface HostForwarderOptions {
  ports: readonly number[];
  /** Where the computer is. Default: `host.docker.internal`. */
  hostName?: string;
  /** Seams for tests. */
  lookup?: LookupAll;
  routes?: () => string;
  /** The port of the computer behind a port here. Default: the same one. */
  portOnHost?: (port: number) => number;
  log?: (line: string) => void;
}

/** Listens on 127.0.0.1 and ::1 for every port. Start it before the browser. */
export async function startHostForwarder(opts: HostForwarderOptions): Promise<HostAccess> {
  const hostName = opts.hostName ?? HOST_NAME;
  const lookup: LookupAll = opts.lookup ?? ((host) => dnsLookup(host, { all: true, verbatim: true }));
  const portOnHost = opts.portOnHost ?? ((p: number) => p);
  const addressesOf = async (name: string): Promise<string[]> => (net.isIP(name) !== 0 ? [name] : (await lookup(name).catch(() => [])).map((a) => a.address));

  const found = (await Promise.all([hostName, ...HOST_NAMES].map(addressesOf))).flat();
  let gateway: string | undefined;
  try { gateway = gatewayOf((opts.routes ?? (() => readFileSync('/proc/net/route', 'utf8')))()); } catch { /* not Linux */ }
  // Loopback is judged by its port, not as "the computer".
  const own = new Set([...found, ...(gateway !== undefined ? [gateway] : [])].map((a) => a.toLowerCase()).filter((a) => !isLoopback(a)));

  const sockets = new Set<net.Socket>();
  const keep = (s: net.Socket): net.Socket => { sockets.add(s); s.once('close', () => sockets.delete(s)); return s; };
  const toHost = async (port: number): Promise<net.Socket | 'no_host' | 'refused'> => {
    const ips = await addressesOf(hostName);
    if (ips.length === 0) return 'no_host';
    for (const ip of ips) {
      const s = await new Promise<net.Socket | undefined>((done) => {
        const c = net.connect({ host: ip, port: portOnHost(port) });
        const fail = (): void => { c.destroy(); done(undefined); };
        c.setTimeout(CONNECT_MS, fail);
        c.once('error', fail);
        c.once('connect', () => { c.setTimeout(0); c.off('error', fail); c.on('error', () => c.destroy()); done(keep(c)); });
      });
      if (s !== undefined) return s;
    }
    return 'refused';
  };

  const servers: net.Server[] = [];
  const closeAll = async (): Promise<void> => {
    const closed = servers.map((s) => new Promise<void>((done) => s.close(() => done())));
    for (const s of sockets) s.destroy();
    await Promise.all(closed);
  };
  const listen = (port: number, host: string): Promise<void> => new Promise((done, fail) => {
    const server = net.createServer({ allowHalfOpen: true }, (client) => {
      keep(client);
      client.on('error', () => client.destroy());
      client.pause();
      void toHost(port).then((up) => {
        if (typeof up === 'string' || client.destroyed) { client.destroy(); if (typeof up !== 'string') up.destroy(); return; }
        client.once('close', () => up.destroy());
        up.once('close', () => client.destroy());
        client.pipe(up).pipe(client);
      });
    });
    server.once('error', fail);
    server.listen({ port, host, ipv6Only: host === '::1' }, () => { server.unref(); servers.push(server); done(); });
  });
  for (const port of opts.ports) {
    try {
      await listen(port, '127.0.0.1');
    } catch (err) {
      await closeAll();
      throw new Error(`Port ${String(port)} could not be opened inside the container (${(err as NodeJS.ErrnoException).code ?? 'error'}). Check HOIKE_HOST_PORTS.`);
    }
    // A container without IPv6 has no ::1 to listen on, and then nothing in it asks for ::1 either.
    await listen(port, '::1').catch((err: NodeJS.ErrnoException) => { if (err.code !== 'EADDRNOTAVAIL' && err.code !== 'EAFNOSUPPORT') opts.log?.(`localhost:${String(port)} is open on 127.0.0.1 only`); });
  }

  const ports = new Set(opts.ports);
  return {
    ports,
    isHost: (h) => { const x = h.toLowerCase().replace(/^\[|\]$/g, '').replace(/^::ffff:(?=\d+\.)/, '').replace(/\.$/, ''); return HOST_NAMES.has(x) || x === hostName || own.has(x); },
    unreachable: async (url) => {
      const host = hostOf(url);
      if (host === undefined) return undefined;
      const u = new URL(url);
      const port = u.port !== '' ? Number(u.port) : u.protocol === 'https:' ? 443 : 80;
      if (HOST_NAMES.has(host) || host === hostName) return `Use http://localhost:${String(port)} for an app on your own computer, not ${host}.`;
      if (!isLoopback(host)) return undefined;
      if (!ports.has(port)) return `Port ${String(port)} isn't one this container passes on to your computer (it passes ${[...ports].join(', ')}). Start the container with \`-e HOIKE_HOST_PORTS=${[...ports, port].join(',')}\`.`;
      const up = await toHost(port);
      if (up === 'no_host') return NO_HOST;
      if (up === 'refused') return NOT_REACHABLE;
      up.destroy();
      return undefined;
    },
    close: closeAll,
  };
}
