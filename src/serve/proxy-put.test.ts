import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createServer as createTlsServer } from 'node:https';
import { connect as netConnect, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { TEST_CERT, TEST_KEY } from './test-tls.js';
import { CONTRACT_VERSION, acceptJob, type Job } from '../contract/index.js';
import { readOnlyRules } from '../contract/safety.js';
import { sendThroughProxy } from './proxy-put.js';

const link = { url: 'https://storage.test/p?sig=SECRET', method: 'PUT', headers: {} };

it('a proxy that refuses the tunnel means nothing is sent, and the error names neither link nor proxy', async () => {
  let asked = '';
  const proxy = createServer();
  proxy.on('connect', (req, socket) => { asked = req.url ?? ''; socket.end('HTTP/1.1 403 Forbidden\r\n\r\n'); });
  await new Promise<void>((r) => proxy.listen(0, '127.0.0.1', r));
  try {
    const err = await sendThroughProxy(`http://127.0.0.1:${String((proxy.address() as AddressInfo).port)}`, link, new Uint8Array(3), AbortSignal.timeout(2000)).then(() => undefined, (e: Error) => e);
    expect(asked).toBe('storage.test:443');
    expect(err?.message).toBe('proxy upload failed');
  } finally { proxy.close(); }
});

/** A local proxy that really tunnels: CONNECT storage.test:443 goes to the TLS server, whatever the name. Nothing else can resolve `storage.test`. */
async function tunnelTo(port: number): Promise<{ url: string; close: () => void; asked: string[] }> {
  const asked: string[] = [];
  const proxy = createServer();
  proxy.on('connect', (req, client) => {
    asked.push(req.url ?? '');
    const upstream = netConnect(port, '127.0.0.1', () => { client.write('HTTP/1.1 200 Connection established\r\n\r\n'); upstream.pipe(client); client.pipe(upstream); });
    upstream.on('error', () => client.destroy()); client.on('error', () => upstream.destroy());
  });
  await new Promise<void>((r) => proxy.listen(0, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${String((proxy.address() as AddressInfo).port)}`, close: () => { proxy.close(); proxy.closeAllConnections(); }, asked };
}

it('an upload goes through the tunnel it opened: the bytes arrive at a TLS server that no name can reach', async () => {
  const got: Buffer[] = [];
  let seen = '';
  const storage = createTlsServer({ cert: TEST_CERT, key: TEST_KEY }, (req, res) => {
    seen = `${req.method ?? ''} ${req.url ?? ''} ${req.headers['content-type'] ?? ''}`;
    req.on('data', (c: Buffer) => got.push(c));
    req.on('end', () => { res.statusCode = 200; res.end('ok'); });
  });
  await new Promise<void>((r) => storage.listen(0, '127.0.0.1', r));
  const proxy = await tunnelTo((storage.address() as AddressInfo).port);
  try {
    const bytes = new Uint8Array(5_000_000).map((_, i) => i % 251);
    const status = await sendThroughProxy(proxy.url, { url: 'https://storage.test/p?sig=SECRET', method: 'PUT', headers: { 'content-type': 'image/png' } }, bytes, AbortSignal.timeout(10_000), { ca: TEST_CERT });
    expect(status).toBe(200);
    expect(proxy.asked).toEqual(['storage.test:443']);
    expect(seen).toBe('PUT /p?sig=SECRET image/png');
    expect(Buffer.concat(got).equals(Buffer.from(bytes))).toBe(true);
  } finally { proxy.close(); storage.close(); storage.closeAllConnections(); }
}, 20_000);

it('the Host header is the name alone on 443, and keeps another port: a presigned link signs the host as its URL has it', async () => {
  const hosts: string[] = [];
  const storage = createTlsServer({ cert: TEST_CERT, key: TEST_KEY }, (req, res) => { hosts.push(req.headers.host ?? ''); req.resume(); req.on('end', () => { res.statusCode = 200; res.end(); }); });
  await new Promise<void>((r) => storage.listen(0, '127.0.0.1', r));
  const proxy = await tunnelTo((storage.address() as AddressInfo).port);
  try {
    expect(await sendThroughProxy(proxy.url, { url: 'https://storage.test/p?sig=SECRET', method: 'PUT', headers: {} }, new Uint8Array(3), AbortSignal.timeout(3000), { ca: TEST_CERT })).toBe(200);
    expect(await sendThroughProxy(proxy.url, { url: 'https://storage.test:8443/p?sig=SECRET', method: 'PUT', headers: {} }, new Uint8Array(3), AbortSignal.timeout(3000), { ca: TEST_CERT })).toBe(200);
    expect(hosts).toEqual(['storage.test', 'storage.test:8443']);
    expect(proxy.asked).toEqual(['storage.test:443', 'storage.test:8443']);
  } finally { proxy.close(); storage.close(); storage.closeAllConnections(); }
}, 10_000);

it('an answer cut off partway ends the upload within the limit, not never', async () => {
  const storage = createTlsServer({ cert: TEST_CERT, key: TEST_KEY }, (req, res) => {
    req.resume();
    req.on('end', () => { res.writeHead(200, { 'content-length': '1000' }); res.write('part'); setTimeout(() => res.socket?.destroy(), 50); });
  });
  await new Promise<void>((r) => storage.listen(0, '127.0.0.1', r));
  const proxy = await tunnelTo((storage.address() as AddressInfo).port);
  try {
    const started = Date.now();
    // A status already known when the answer breaks is the answer; the limit is 20 s in the runner, 3 s here.
    const status = await sendThroughProxy(proxy.url, { url: 'https://storage.test/p', method: 'PUT', headers: {} }, new Uint8Array(10), AbortSignal.timeout(3000), { ca: TEST_CERT });
    expect(status).toBe(200);
    expect(Date.now() - started).toBeLessThan(2500);
  } finally { proxy.close(); storage.close(); storage.closeAllConnections(); }
}, 10_000);

it('the abort signal ends an upload whose answer never comes', async () => {
  const storage = createTlsServer({ cert: TEST_CERT, key: TEST_KEY }, (req) => { req.resume(); /* never answers */ });
  await new Promise<void>((r) => storage.listen(0, '127.0.0.1', r));
  const proxy = await tunnelTo((storage.address() as AddressInfo).port);
  try {
    const started = Date.now();
    const err = await sendThroughProxy(proxy.url, { url: 'https://storage.test/p', method: 'PUT', headers: {} }, new Uint8Array(10), AbortSignal.timeout(800), { ca: TEST_CERT }).then(() => undefined, (e: Error) => e);
    expect(err?.message).toBe('proxy upload failed');
    expect(Date.now() - started).toBeLessThan(2000);
  } finally { proxy.close(); storage.close(); storage.closeAllConnections(); }
}, 10_000);

const SITE = 'https://books.test';
const jobAt = (url: string): unknown => ({
  contract: CONTRACT_VERSION, jobId: 'jr_1', leaseId: 'lease_1', kind: 'journey', capture: 'full', maxSeconds: 60,
  target: { product: { id: 'books' }, environment: { id: 'e', name: 'staging' }, baseUrl: url, baseUrls: { web: url }, allowedOrigins: [url], refusedHosts: [] },
  signIn: { how: 'visitor', role: 'anonymous' }, safety: { writes: 'none', rules: readOnlyRules([url]) }, browser: { device: 'Desktop' },
  work: { journeyId: 'j1', versionId: 'jv_1', name: 'Look', role: 'anonymous', window: {}, templates: { tag: 'hk000001' }, checks: [], steps: [{ event: { kind: 'navigate', payload: '/a' } }] },
}) as unknown as Job;
const eai = async (): Promise<never> => { throw Object.assign(new Error('x'), { code: 'EAI_AGAIN' }); };

it('with no DNS the proxy decides names, but private addresses, loopback names and a name that does not exist are still refused here', async () => {
  expect(await acceptJob(jobAt(SITE), { keyType: 'hosted', lookup: eai, deferWithoutDns: true })).toMatchObject({ ok: true });
  expect(await acceptJob(jobAt('http://10.0.0.5'), { keyType: 'hosted', lookup: eai, deferWithoutDns: true })).toMatchObject({ ok: false, code: 'env_not_public' });
  expect(await acceptJob(jobAt('http://169.254.169.254'), { keyType: 'hosted', lookup: eai, deferWithoutDns: true })).toMatchObject({ ok: false, code: 'env_not_public' });
  expect(await acceptJob(jobAt('http://localhost:3000'), { keyType: 'hosted', lookup: eai, deferWithoutDns: true })).toMatchObject({ ok: false, code: 'env_not_public' });
  expect(await acceptJob(jobAt(SITE), { keyType: 'hosted', lookup: async () => [{ address: '10.0.0.5', family: 4 }] })).toMatchObject({ ok: false, code: 'env_not_public' });
  const gone = async (): Promise<never> => { throw Object.assign(new Error('x'), { code: 'ENOTFOUND' }); };
  expect(await acceptJob(jobAt(SITE), { keyType: 'hosted', lookup: gone })).toMatchObject({ ok: false, code: 'env_not_public' });
});

it('a file goes through the tunnel too, whole, and is never read into memory at once by its caller', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hoike-put-'));
  const path = join(dir, 'f');
  const bytes = Buffer.alloc(4_000_000).map((_, i) => i % 253);
  writeFileSync(path, bytes);
  const got: Buffer[] = [];
  let length = '';
  const storage = createTlsServer({ cert: TEST_CERT, key: TEST_KEY }, (req, res) => { length = req.headers['content-length'] ?? ''; req.on('data', (c: Buffer) => got.push(c)); req.on('end', () => { res.statusCode = 200; res.end(); }); });
  await new Promise<void>((r) => storage.listen(0, '127.0.0.1', r));
  const proxy = await tunnelTo((storage.address() as AddressInfo).port);
  try {
    expect(await sendThroughProxy(proxy.url, { url: 'https://storage.test/p', method: 'PUT', headers: {} }, { path, bytes: bytes.length }, AbortSignal.timeout(10_000), { ca: TEST_CERT })).toBe(200);
    expect(length).toBe(String(bytes.length));
    expect(Buffer.concat(got).equals(bytes)).toBe(true);
  } finally { proxy.close(); storage.close(); storage.closeAllConnections(); rmSync(dir, { recursive: true, force: true }); }
}, 20_000);
