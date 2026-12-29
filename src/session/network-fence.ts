import { lookup as dnsLookup } from 'node:dns/promises';
import http from 'node:http';
import net, { type AddressInfo } from 'node:net';
import type { Duplex } from 'node:stream';
import { bareHost } from '../contract/parts.js';
import { siteHostOf } from '../contract/safety.js';
import type { RefusedAddress } from '../contract/shared.js';
import { isLoopback, type HostFence } from '../net/host-forwarder.js';
import { isPublicAddress, type LookupAll } from '../net/public-address.js';

// The wall a page script cannot get round. A step is checked before it runs, and the page after it, but a script's `fetch` has come and gone by
// then. So every session's browser sends ALL its traffic (frames, workers, popups, web sockets, localhost too: `egressLaunchEnv`) through this small proxy, which lives in the runner's
// own process, belongs to that one browser, and decides by host and port before a connection exists:
//   1. a refused host, and for a job that changes a site with nobody watching a host marked live: never, however it is spelled;
//   2. the target's own origins, its sign-in's and its identity provider's: always;
//   3. anything else (an app's fonts, its CDN, its error reporting): as the app asks, until the session runs its first script. From then on only what the app had already used. That is
//      for the rest of the browser's life, because a script can leave a timer behind that outlives it and the page.
// It reads no TLS: for https it sees a host and a port, never a path or a body. So a script can still call an outside origin the app itself calls.

export interface NetworkFenceOptions {
  /** Origins that are always reached. */
  origins: readonly string[];
  refusedHosts: readonly string[];
  /** Hosts of sites the runner's owner marked live, for a job that writes: refused as those are. */
  liveHosts?: readonly string[] | undefined;
  /** The deployment's own egress proxy (`http://host:port`): everything allowed here goes on through it. Absent: this connects by itself. */
  upstream?: string | undefined;
  /**
   * In a container: what of the computer around it may be reached, which is `localhost` on the listed ports (`net/host-forwarder.ts` is behind them) and nothing else. Loopback is then
   * connected to from here and never through `upstream`, whose loopback is another machine's.
   */
  host?: HostFence | undefined;
  /** A seam for tests. */
  lookup?: LookupAll | undefined;
}

export interface NetworkFence {
  /** What the browser is given as its proxy. */
  url: string;
  /** Called before the first script: from here on no new outside origin is reached. */
  freeze(): void;
  readonly frozen: boolean;
  /** What was refused since the last call. */
  takeRefused(): RefusedAddress[];
  /**
   * Was this address's host and port refused, and never once reached? Then nothing sent there arrived, so it is not called a write. Once a connection to it has been made, what was
   * sent there may have arrived, a refusal before or after it or not (an egress proxy can answer 503 and then let the next one through).
   */
  hasRefused(url: string): boolean;
  /** The addresses something was asked of that have not begun to answer yet, the longest wait first: what a page that does not finish opening is waiting for. Through a tunnel (https) nothing can be read, so any byte back counts: a server that greets the browser and then says no more is not listed. */
  waiting(): Array<{ address: string; ms: number }>;
  close(): Promise<void>;
}

const MAX_REFUSED = 50;
const MAX_HEADER = 256 * 1024;
const CONNECT_MS = 30_000;
/** Headers that are about one connection, not about the message. */
const HOP = new Set(['connection', 'keep-alive', 'proxy-connection', 'proxy-authorization', 'proxy-authenticate', 'te', 'trailer', 'transfer-encoding', 'upgrade']);

class Refused extends Error {}

const plainHost = (host: string): string => bareHost(host.replace(/^\[|\]$/g, ''));
const keyOf = (host: string, port: number): string => `${plainHost(host)}:${String(port)}`;
const portOf = (u: URL): number => (u.port !== '' ? Number(u.port) : u.protocol === 'https:' ? 443 : 80);
const written = (host: string, port: number, tunnel: boolean): string => {
  const h = host.includes(':') ? `[${host}]` : host;
  return port === 443 ? `https://${h}` : port === 80 && !tunnel ? `http://${h}` : `${tunnel ? '' : 'http://'}${h}:${String(port)}`;
};

/** Link-local addresses, where cloud machines answer with their credentials. Refused whoever asks, a target included. */
function isMetadata(ip: string): boolean {
  const v4 = ip.toLowerCase().replace(/^::ffff:(?=\d+\.)/, '');
  return v4.startsWith('169.254.') || v4 === '100.100.100.200' || /^fe[89ab]/.test(v4) || /^::ffff:a9fe:/.test(v4) || v4 === 'fd00:ec2::254';
}

/** A lookup that answers with addresses already checked. Node tries them in turn. */
const answering = (ips: readonly string[]): net.LookupFunction => (_host, o, done) => {
  const all = ips.map((address) => ({ address, family: net.isIP(address) }));
  if (o.all === true) done(null, all);
  else done(null, all[0]!.address, all[0]!.family);
};

export async function startNetworkFence(opts: NetworkFenceOptions): Promise<NetworkFence> {
  const upstream = opts.upstream !== undefined ? new URL(opts.upstream) : undefined;
  if (upstream !== undefined && (upstream.protocol !== 'http:' || upstream.hostname === '')) throw new Error('the egress proxy of a session must be an http:// address, so no browser was started');
  const lookup: LookupAll = opts.lookup ?? ((host) => dnsLookup(host, { all: true, verbatim: true }));
  const own = new Set(opts.origins.map((o) => { const u = new URL(o); return keyOf(u.hostname, portOf(u)); }));
  const never = new Set(opts.refusedHosts.map(siteHostOf));
  const live = new Set((opts.liveHosts ?? []).map(siteHostOf));
  const used = new Set<string>();
  const refused = new Map<string, RefusedAddress>();
  const everRefused = new Set<string>();
  const reached = new Set<string>();
  const sockets = new Set<Duplex>();
  const unanswered = new Set<{ address: string; since: number }>();
  /** Notes that an address was asked; what it gives back is called when it has answered, or never will. */
  const asked = (host: string, port: number, tunnel: boolean): (() => void) => {
    const w = { address: written(host, port, tunnel).slice(0, 300), since: Date.now() };
    unanswered.add(w);
    return () => { unanswered.delete(w); };
  };
  const agent = new http.Agent({ keepAlive: true });
  let frozen = false;

  const resolve = async (host: string): Promise<string[]> => {
    if (net.isIP(host) !== 0) return [host];
    if (/(^|\.)localhost$/.test(host)) return ['127.0.0.1', '::1'];
    return (await lookup(host)).map((a) => a.address);
  };
  /** An app on a private network calls its neighbors there. A public one has no business with them. */
  let targetIsPrivate: Promise<boolean> | undefined;
  const privateTarget = (): Promise<boolean> => (targetIsPrivate ??= Promise.all(opts.origins.map((o) => resolve(plainHost(new URL(o).hostname)).catch((): string[] => [])))
    .then((all) => all.flat().some((ip) => !isPublicAddress(ip) && (opts.host === undefined || !isLoopback(ip)))));

  /** In a container, the computer it runs on is reached by `localhost` and a listed port, or not at all: a target is no exception. */
  const onComputer = (hostOrIp: string, port: number): void => {
    if (opts.host === undefined) return;
    if (opts.host.isHost(hostOrIp)) throw new Refused('it is the computer this container runs on, which is reached only as localhost, on the listed ports');
    if (isLoopback(hostOrIp) && !opts.host.ports.has(port)) throw new Refused(`port ${String(port)} of your computer is not listed in HOIKE_HOST_PORTS`);
  };
  /** Through the deployment's proxy, or from here? */
  const direct = (host: string): boolean => upstream === undefined || (opts.host !== undefined && isLoopback(host));

  const judge = (host: string, port: number): void => {
    const key = keyOf(host, port);
    const site = siteHostOf(host);
    if (never.has(site)) throw new Refused(`${host} is a refused host`);
    if (live.has(site)) throw new Refused(`${host} is marked as a live site in the runner's settings, and this job changes data`);
    onComputer(host, port);
    if (own.has(key) || used.has(key)) return;
    if (frozen) throw new Refused('it is outside the target, and the app had not used it before this session ran a script');
    used.add(key);
  };

  /** The checked addresses to connect to. They are used as they are, so a name cannot answer differently a moment later. */
  const addresses = async (host: string, port: number): Promise<string[]> => {
    const found = await resolve(host);
    if (found.length === 0) throw new Error(`${host} has no address`);
    for (const ip of found) onComputer(ip, port); // a name of any other site can lead here too
    const inside = found.filter((ip) => !isPublicAddress(ip));
    if (found.some(isMetadata) || (inside.length > 0 && !own.has(keyOf(host, port)) && !(await privateTarget()))) throw new Refused(`${host} is on a private or reserved network`);
    return found;
  };

  const note = (host: string, port: number, tunnel: boolean, why: string): void => {
    everRefused.add(keyOf(host, port));
    const address = written(host, port, tunnel).slice(0, 300);
    if (refused.size < MAX_REFUSED) refused.set(address, { address, why });
  };
  const keep = <T extends Duplex>(s: T): T => {
    sockets.add(s);
    s.once('close', () => sockets.delete(s));
    s.on('error', () => s.destroy());
    return s;
  };

  const dial = async (host: string, port: number): Promise<net.Socket> => {
    let last: unknown;
    for (const ip of await addresses(host, port)) {
      try {
        return await new Promise<net.Socket>((done, fail) => {
          const s = net.connect({ host: ip, port });
          s.setTimeout(CONNECT_MS, () => s.destroy(new Error('timed out')));
          s.once('error', fail);
          s.once('connect', () => { s.setTimeout(0); s.off('error', fail); done(keep(s)); });
        });
      } catch (err) {
        last = err;
      }
    }
    throw last;
  };
  const tunnelThrough = (proxy: URL, host: string, port: number): Promise<Duplex> => new Promise((done, fail) => {
    const authority = `${host.includes(':') ? `[${host}]` : host}:${String(port)}`;
    const req = http.request({ host: plainHost(proxy.hostname), port: portOf(proxy), method: 'CONNECT', path: authority, headers: { host: authority }, agent: false, timeout: CONNECT_MS });
    req.once('timeout', () => req.destroy(new Error('timed out')));
    req.once('error', fail);
    req.once('connect', (res, socket, head) => {
      if (res.statusCode !== 200) {
        socket.destroy();
        fail(new Refused('the egress proxy refused it'));
        return;
      }
      socket.setTimeout(0);
      if (head.length > 0) socket.unshift(head);
      done(keep(socket));
    });
    req.once('response', (res) => { res.resume(); fail(new Refused('the egress proxy refused it')); });
    req.end();
  });

  const server = http.createServer({ maxHeaderSize: MAX_HEADER, requestTimeout: 0 }, (req, res) => {
    const answer = (status: number, text: string): void => {
      if (res.headersSent) res.destroy();
      else res.writeHead(status, { 'content-type': 'text/plain; charset=utf-8', connection: 'close' }).end(text);
    };
    void (async () => {
      let u: URL;
      try {
        u = new URL(req.url ?? '');
      } catch {
        return answer(400, 'This is a proxy.'); // a page that asks this port directly, not through it
      }
      if (u.protocol !== 'http:') return answer(400, 'This proxy takes http addresses, and CONNECT for the rest.');
      const host = plainHost(u.hostname);
      const port = portOf(u);
      const answered = asked(host, port, false);
      res.once('close', answered);
      try {
        judge(host, port);
        const headers = Object.fromEntries(Object.entries(req.headers).filter(([k]) => !HOP.has(k)));
        headers['host'] = u.host;
        // The checked addresses are what the name means here, all of them: an app may listen on only one (`localhost` is 127.0.0.1 and ::1).
        const ips = direct(host) ? await addresses(host, port) : [];
        const to = direct(host)
          ? { host: ips.length === 1 ? ips[0]! : host, port, path: u.pathname + u.search, ...(ips.length > 1 ? { lookup: answering(ips) } : {}) }
          : { host: plainHost(upstream!.hostname), port: portOf(upstream!), path: u.href };
        const up = http.request({ ...to, method: req.method, headers, agent, maxHeaderSize: MAX_HEADER }, (r) => {
          answered();
          const raw: string[] = [];
          for (let i = 0; i < r.rawHeaders.length; i += 2) if (!HOP.has(r.rawHeaders[i]!.toLowerCase())) raw.push(r.rawHeaders[i]!, r.rawHeaders[i + 1]!);
          res.writeHead(r.statusCode ?? 502, raw);
          r.on('error', () => res.destroy());
          r.pipe(res);
        });
        up.once('socket', (s: net.Socket) => {
          const arrived = (): void => { reached.add(keyOf(host, port)); };
          if (s.connecting) s.once('connect', arrived); else arrived();
        });
        up.on('error', () => answer(502, 'The address did not answer.'));
        res.once('close', () => up.destroy());
        req.pipe(up);
      } catch (err) {
        if (err instanceof Refused) note(host, port, false, err.message);
        answer(err instanceof Refused ? 403 : 502, err instanceof Refused ? `Refused: ${err.message}.` : 'The address did not answer.');
      }
    })();
  });
  server.on('connection', (s) => keep(s));
  server.on('clientError', (_err, s) => s.destroy());
  server.on('connect', (req: http.IncomingMessage, client: Duplex, head: Buffer) => {
    void (async () => {
      const m = /^(.+):(\d{1,5})$/.exec(req.url ?? '');
      if (m === null) return void client.end('HTTP/1.1 400 Bad Request\r\n\r\n');
      const host = plainHost(m[1]!);
      const port = Number(m[2]);
      const answered = asked(host, port, true);
      try {
        judge(host, port);
        const up: Duplex = direct(host) ? await dial(host, port) : await tunnelThrough(upstream!, host, port);
        reached.add(keyOf(host, port));
        if (client.destroyed) return void up.destroy();
        client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        // An open tunnel is no answer: the first byte back is. Only once something was asked, because the browser opens tunnels it may never use.
        const sent = (): void => {
          const heard = asked(host, port, true);
          up.once('data', heard);
          up.once('close', heard);
          client.once('end', heard); // the browser no longer waits for it
        };
        if (head.length > 0) sent(); else client.once('data', sent);
        if (head.length > 0) up.write(head);
        client.once('close', () => up.destroy());
        up.once('close', () => client.destroy());
        up.pipe(client).pipe(up);
      } catch (err) {
        if (err instanceof Refused) note(host, port, true, err.message);
        client.end(`HTTP/1.1 ${err instanceof Refused ? '403 Forbidden' : '502 Bad Gateway'}\r\n\r\n`);
      } finally {
        answered();
      }
    })();
  });
  await new Promise<void>((done, fail) => { server.once('error', fail); server.listen(0, '127.0.0.1', done); });
  server.unref();

  return {
    url: `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`,
    freeze: () => { frozen = true; },
    get frozen() { return frozen; },
    takeRefused: () => { const out = [...refused.values()]; refused.clear(); return out; },
    hasRefused: (url) => { const u = new URL(url); const key = keyOf(u.hostname, portOf(u)); return everRefused.has(key) && !reached.has(key); },
    waiting: () => { const now = Date.now(); return [...unanswered].map((w) => ({ address: w.address, ms: now - w.since })).sort((a, b) => b.ms - a.ms); },
    close: async () => {
      agent.destroy();
      const closed = new Promise<void>((done) => server.close(() => done()));
      for (const s of sockets) s.destroy();
      server.closeAllConnections();
      await closed;
    },
  };
}
