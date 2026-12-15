import { lookup as dnsLookup } from 'node:dns/promises';
import { isIPv6 } from 'node:net';

/**
 * The SSRF guard in code. Hoʻike opens customer-supplied URLs in Chrome on our own network, so every address it is
 * asked to test must be on the public internet. This is the application's check, for a clear refusal before a run, crawl or session opens a
 * browser. It is not the only one: Chrome sends all its traffic through an egress proxy that checks every connection again (redirects and DNS
 * rebinding included), and the host drops container traffic to link-local and the VPC.
 *
 * IPv4 is refused by range (a denylist of every special-purpose block). IPv6 is allowed only inside global unicast (2000::/3), minus its
 * special blocks; the IPv4-mapped, IPv4-translated and NAT64 forms are judged by the IPv4 address inside them. `HOIKE_DENY_CIDRS` (a comma
 * list, the deployment's own networks) is refused on top; a list that cannot be read refuses everything rather than guarding less.
 */

/** The refusal code every caller answers with (a 409 on the routes). */
export const ENV_NOT_PUBLIC = 'env_not_public';

/** Thrown by `assertPublicHttpUrl`. `code` is always `env_not_public`; the message is plain and never echoes a resolved address. */
export class PublicAddressError extends Error {
  readonly code = ENV_NOT_PUBLIC;
  constructor(message: string) {
    super(message);
    this.name = 'PublicAddressError';
  }
}

/** Resolves a host name to all its addresses (a seam for tests; default `dns.lookup` with `all: true`). */
export type LookupAll = (host: string) => Promise<ReadonlyArray<{ address: string; family: number }>>;

const defaultLookup: LookupAll = (host) => dnsLookup(host, { all: true, verbatim: true });

// ---------------------------------------------------------------- parsing

/**
 * An IPv4 address read the way a browser reads a host (WHATWG URL, "IPv4 parser"): one to four dot-separated parts, each decimal, `0x` hex or
 * `0` octal, the last part filling the bytes that remain. So `2130706433`, `0x7f000001`, `0177.0.0.1` and `127.1` are all 127.0.0.1.
 * Undefined when the text is not such an address.
 */
function parseIPv4(text: string): number | undefined {
  const parts = text.split('.');
  if (parts[parts.length - 1] === '' && parts.length > 1) parts.pop(); // one trailing dot, as a browser allows
  if (parts.length === 0 || parts.length > 4) return undefined;
  const nums: number[] = [];
  for (const p of parts) {
    let n: number;
    if (/^0[xX][0-9a-fA-F]*$/.test(p)) n = p.length === 2 ? 0 : Number.parseInt(p.slice(2), 16);
    else if (/^0[0-7]+$/.test(p)) n = Number.parseInt(p.slice(1), 8);
    else if (/^(0|[1-9][0-9]*)$/.test(p)) n = Number.parseInt(p, 10);
    else return undefined;
    if (!Number.isFinite(n)) return undefined;
    nums.push(n);
  }
  const last = nums.pop()!;
  if (nums.some((n) => n > 255)) return undefined;
  if (last >= 256 ** (4 - nums.length)) return undefined;
  let value = last;
  nums.forEach((n, i) => { value += n * 256 ** (3 - i); });
  return value;
}

/** Sixteen bytes of an IPv6 address (without brackets or zone), or undefined. */
function parseIPv6(text: string): number[] | undefined {
  if (!isIPv6(text)) return undefined;
  let head = text;
  let tail4: number[] = [];
  const lastColon = head.lastIndexOf(':');
  const after = head.slice(lastColon + 1);
  if (after.includes('.')) {
    const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(after);
    if (!v4) return undefined;
    tail4 = v4.slice(1).map(Number);
    if (tail4.some((n) => n > 255)) return undefined;
    head = head.slice(0, lastColon + 1) + '0:0'; // stand-in groups, replaced below
  }
  const halves = head.split('::');
  if (halves.length > 2) return undefined;
  const groups = (s: string): string[] => (s === '' ? [] : s.split(':'));
  const left = groups(halves[0]!);
  const right = halves.length === 2 ? groups(halves[1]!) : [];
  const fill = halves.length === 2 ? 8 - left.length - right.length : 0;
  if (fill < 0 || (halves.length === 1 && left.length !== 8)) return undefined;
  const all = [...left, ...Array<string>(fill).fill('0'), ...right];
  const bytes: number[] = [];
  for (const g of all) {
    const n = Number.parseInt(g, 16);
    if (!/^[0-9a-fA-F]{1,4}$/.test(g) || !Number.isFinite(n)) return undefined;
    bytes.push(n >> 8, n & 0xff);
  }
  if (tail4.length === 4) bytes.splice(12, 4, ...tail4);
  return bytes.length === 16 ? bytes : undefined;
}

type Parsed = { v: 4; value: number } | { v: 6; bytes: number[] };

/** The address in `ip`: brackets and an IPv6 zone (`%en0`) are taken off first. */
function parse(ip: string): Parsed | undefined {
  let s = ip;
  if (s.startsWith('[') && s.endsWith(']')) s = s.slice(1, -1);
  if (s.includes(':')) {
    const zone = s.indexOf('%');
    if (zone !== -1) {
      if (zone === s.length - 1) return undefined;
      s = s.slice(0, zone);
    }
    const bytes = parseIPv6(s);
    return bytes ? { v: 6, bytes } : undefined;
  }
  const value = parseIPv4(s);
  return value === undefined ? undefined : { v: 4, value };
}

// ---------------------------------------------------------------- ranges

interface Cidr4 { base: number; bits: number }
interface Cidr6 { bytes: number[]; bits: number }

const v4 = (text: string): Cidr4 => {
  const [addr, bits] = text.split('/');
  return { base: parseIPv4(addr!)!, bits: Number(bits) };
};
const v6 = (text: string): Cidr6 => {
  const [addr, bits] = text.split('/');
  return { bytes: parseIPv6(addr!)!, bits: Number(bits) };
};

const in4 = (value: number, c: Cidr4): boolean => {
  if (c.bits === 0) return true;
  const size = 2 ** (32 - c.bits);
  return Math.floor(value / size) === Math.floor(c.base / size);
};
const in6 = (bytes: readonly number[], c: Cidr6): boolean => {
  let bits = c.bits;
  for (let i = 0; i < 16 && bits > 0; i++, bits -= 8) {
    const mask = bits >= 8 ? 0xff : (0xff << (8 - bits)) & 0xff;
    if ((bytes[i]! & mask) !== (c.bytes[i]! & mask)) return false;
  }
  return true;
};

/** Every IPv4 block that is not the public internet (IANA special-purpose registry, RFC 6890 and later). */
const DENIED_V4: readonly Cidr4[] = [
  '0.0.0.0/8', // this network
  '10.0.0.0/8', // private
  '100.64.0.0/10', // CGNAT
  '127.0.0.0/8', // loopback
  '169.254.0.0/16', // link-local, instance metadata
  '172.16.0.0/12', // private
  '192.0.0.0/24', // IETF protocol assignments
  '192.0.2.0/24', // documentation
  '192.88.99.0/24', // 6to4 relay anycast
  '192.168.0.0/16', // private
  '198.18.0.0/15', // benchmarking
  '198.51.100.0/24', // documentation
  '203.0.113.0/24', // documentation
  '224.0.0.0/4', // multicast
  '240.0.0.0/4', // reserved, and the broadcast address
].map(v4);

/** IPv6 is public only inside global unicast. */
const GLOBAL_UNICAST = v6('2000::/3');

/** The blocks inside global unicast that are not the public internet. */
const DENIED_V6: readonly Cidr6[] = [
  '2001::/23', // IETF protocol assignments: Teredo, ORCHID, benchmarking
  '2001:db8::/32', // documentation
  '2002::/16', // 6to4 (deprecated, and it tunnels to an IPv4 address)
  '3fff::/20', // documentation
].map(v6);

/** Forms that carry an IPv4 address in their last four bytes: judged by that address. */
const EMBEDS_V4: readonly Cidr6[] = [
  '::ffff:0:0/96', // IPv4-mapped
  '::ffff:0:0:0/96', // IPv4-translated (SIIT)
  '64:ff9b::/96', // NAT64, well-known prefix
].map(v6);

/** `HOIKE_DENY_CIDRS`, read on each call so a test (or a reload) sees the current value. `invalid` when any entry cannot be read. */
function denyList(): { v4: Cidr4[]; v6: Cidr6[] } | 'invalid' {
  const raw = process.env['HOIKE_DENY_CIDRS'] ?? '';
  const out = { v4: [] as Cidr4[], v6: [] as Cidr6[] };
  for (const entry of raw.split(',').map((e) => e.trim()).filter((e) => e !== '')) {
    const m = /^([^/]+)\/(\d{1,3})$/.exec(entry);
    if (!m) return 'invalid';
    const bits = Number(m[2]);
    if (m[1]!.includes(':')) {
      const bytes = parseIPv6(m[1]!);
      if (!bytes || bits > 128) return 'invalid';
      out.v6.push({ bytes, bits });
    } else {
      if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(m[1]!)) return 'invalid';
      const base = parseIPv4(m[1]!);
      if (base === undefined || bits > 32) return 'invalid';
      out.v4.push({ base, bits });
    }
  }
  return out;
}

function publicV4(value: number, deny: { v4: Cidr4[] }): boolean {
  return !DENIED_V4.some((c) => in4(value, c)) && !deny.v4.some((c) => in4(value, c));
}

/**
 * Whether `ip` is an address on the public internet. False for anything else, and for text that is not an address. Reads IPv4 in every form a
 * browser does (decimal, hex, octal, short) and IPv6 with or without brackets and a zone.
 */
export function isPublicAddress(ip: string): boolean {
  const parsed = parse(ip);
  if (parsed === undefined) return false;
  const deny = denyList();
  if (deny === 'invalid') return false;
  if (parsed.v === 4) return publicV4(parsed.value, deny);
  const b = parsed.bytes;
  if (EMBEDS_V4.some((c) => in6(b, c))) return publicV4(((b[12]! << 24) >>> 0) + (b[13]! << 16) + (b[14]! << 8) + b[15]!, deny);
  if (!in6(b, GLOBAL_UNICAST)) return false;
  if (DENIED_V6.some((c) => in6(b, c))) return false;
  return !deny.v6.some((c) => in6(b, c));
}

// ---------------------------------------------------------------- URLs

/** Hosts a browser sends to loopback whatever DNS says (Chrome treats `localhost` and every `*.localhost` as loopback). */
const LOOPBACK_NAME = /(^|\.)localhost$/;

/**
 * What can be said of a URL without DNS: throws `PublicAddressError` when it is not http(s), carries credentials, or names a private address
 * or a loopback name; returns the host whose addresses DNS must still give, or undefined when the URL is already shown to be public.
 */
export function checkPublicUrlText(url: string): string | undefined {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    throw new PublicAddressError(`"${url.slice(0, 200)}" is not a web address Hoʻike can test.`);
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    throw new PublicAddressError(`Hoʻike tests only http and https addresses, and ${u.protocol.replace(/:$/, '')} is neither.`);
  }
  if (u.username !== '' || u.password !== '') {
    throw new PublicAddressError('Take the user name and password out of the address: Hoʻike does not sign in through the URL.');
  }
  const host = u.hostname.replace(/^\[|\]$/g, '').toLowerCase().replace(/\.$/, '');
  if (host === '' || LOOPBACK_NAME.test(host)) throw notPublic(host);
  // An address written in the URL (`new URL` has already turned 2130706433 and 0x7f000001 into 127.0.0.1).
  if (parse(host) !== undefined) {
    if (!isPublicAddress(host)) throw notPublic(host);
    return undefined;
  }
  return host;
}

const notPublic = (host: string): PublicAddressError => new PublicAddressError(`Hoʻike tests only sites on the public internet, and ${host} points to a private or reserved network address.`);

/**
 * Throws `PublicAddressError` (code `env_not_public`) unless `url` is an http(s) URL, without credentials, whose host is a public address or a
 * name every one of whose addresses (all of them, IPv4 and IPv6) is public. `opts.lookup` is a seam for tests. `opts.deferWithoutDns` leaves a
 * name to the egress proxy when this network has no DNS (see below); every text check and every answer that does come back still applies.
 */
export async function assertPublicHttpUrl(url: string, opts: { lookup?: LookupAll; deferWithoutDns?: boolean } = {}): Promise<void> {
  const host = checkPublicUrlText(url);
  if (host === undefined) return;
  let answers: ReadonlyArray<{ address: string }>;
  try {
    answers = await (opts.lookup ?? defaultLookup)(host);
  } catch (err) {
    // `deferWithoutDns`: this network has no resolver at all (Docker's answer on the hosted runner's internal network is EAI_AGAIN). Only the
    // egress proxy can look names up there, and it refuses every private, loopback and link-local answer on each connection. A name that
    // simply does not exist (ENOTFOUND) is still refused here.
    if (opts.deferWithoutDns === true && (err as { code?: unknown } | null)?.code === 'EAI_AGAIN') return;
    throw new PublicAddressError(`Hoʻike could not find ${host}: check the address, or that its DNS is public.`);
  }
  if (answers.length === 0) throw new PublicAddressError(`Hoʻike could not find ${host}: check the address, or that its DNS is public.`);
  if (answers.some((a) => !isPublicAddress(a.address))) throw notPublic(host);
}
