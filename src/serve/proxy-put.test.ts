import { mkdtempSync, rmSync, statSync, truncateSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { createServer as createTlsServer } from 'node:https';
import { connect as netConnect, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { TEST_CERT, TEST_KEY } from './test-tls.js';
import { CONTRACT_VERSION, acceptJob, type Job } from '../contract/index.js';
import { readOnlyRules } from '../contract/safety.js';
import { PutFailed, sendFile, sendThroughProxy } from './proxy-put.js';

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
    const { status } = await sendThroughProxy(proxy.url, { url: 'https://storage.test/p?sig=SECRET', method: 'PUT', headers: { 'content-type': 'image/png' } }, bytes, AbortSignal.timeout(10_000), { ca: TEST_CERT });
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
    expect(await sendThroughProxy(proxy.url, { url: 'https://storage.test/p?sig=SECRET', method: 'PUT', headers: {} }, new Uint8Array(3), AbortSignal.timeout(3000), { ca: TEST_CERT })).toEqual({ status: 200 });
    expect(await sendThroughProxy(proxy.url, { url: 'https://storage.test:8443/p?sig=SECRET', method: 'PUT', headers: {} }, new Uint8Array(3), AbortSignal.timeout(3000), { ca: TEST_CERT })).toEqual({ status: 200 });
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
    const { status } = await sendThroughProxy(proxy.url, { url: 'https://storage.test/p', method: 'PUT', headers: {} }, new Uint8Array(10), AbortSignal.timeout(3000), { ca: TEST_CERT });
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
    expect(await sendThroughProxy(proxy.url, { url: 'https://storage.test/p', method: 'PUT', headers: {} }, { path, bytes: bytes.length }, AbortSignal.timeout(10_000), { ca: TEST_CERT })).toEqual({ status: 200 });
    expect(length).toBe(String(bytes.length));
    expect(Buffer.concat(got).equals(bytes)).toBe(true);
  } finally { proxy.close(); storage.close(); storage.closeAllConnections(); rmSync(dir, { recursive: true, force: true }); }
}, 20_000);

describe.each(['straight', 'through the proxy'])('an upload that fails says why, %s', (way) => {
  const dir = mkdtempSync(join(tmpdir(), 'hoike-put-'));
  const path = join(dir, 'film-of-someone.tar');
  const bytes = 4_000_000;
  afterAll(() => { rmSync(dir, { recursive: true, force: true }); });
  /** What one PUT of a file gives, and how many requests storage heard. */
  async function put(body: { path: string; bytes: number }, answer: (req: IncomingMessage, res: ServerResponse) => void): Promise<{ out: unknown; heard: number }> {
    let heard = 0;
    const hear = (req: IncomingMessage, res: ServerResponse): void => { heard++; req.on('error', () => undefined); answer(req, res); };
    const storage = way === 'straight' ? createServer(hear) : createTlsServer({ cert: TEST_CERT, key: TEST_KEY }, hear);
    await new Promise<void>((r) => storage.listen(0, '127.0.0.1', r));
    const { port } = storage.address() as AddressInfo;
    const proxy = await tunnelTo(port);
    const signal = AbortSignal.timeout(5_000);
    try {
      const sent = way === 'straight' ? sendFile({ ...link, url: `http://127.0.0.1:${String(port)}/p?sig=SECRET` }, body, signal) : sendThroughProxy(proxy.url, link, body, signal, { ca: TEST_CERT });
      const out = await sent.catch((err: unknown) => err);
      if (out instanceof Error) expect(`${out.message} ${(out as PutFailed).why}`).not.toMatch(/SECRET|film-of-someone|127\.0\.0\.1|storage\.test/);
      return { out, heard };
    } finally { proxy.close(); storage.close(); storage.closeAllConnections(); }
  }
  const whole = (req: IncomingMessage, res: ServerResponse): void => { req.resume(); req.on('end', () => res.end()); };

  it('a file that is gone, is not whole, or can’t be read', async () => {
    expect(await put({ path, bytes }, whole)).toMatchObject({ out: { why: 'its file could not be opened (ENOENT)', broke: false }, heard: 0 });
    writeFileSync(path, Buffer.alloc(1_000));
    expect(await put({ path, bytes }, whole)).toMatchObject({ out: { why: `its file has 1000 bytes, and should have ${String(bytes)}`, broke: false }, heard: 0 });
    // A folder opens, and fails as it is read.
    expect(await put({ path: dir, bytes: statSync(dir).size }, whole)).toMatchObject({ out: { why: 'its file could not be read (EISDIR)', broke: false } });
  });

  it('a file that gets shorter on the way: at once, and not when the time is over', async () => {
    writeFileSync(path, Buffer.alloc(bytes));
    const from = Date.now();
    // Storage reads nothing until the file is cut, so that most of it is still to be read.
    const { out } = await put({ path, bytes }, (req) => { truncateSync(path, 1_000); req.resume(); });
    expect(out).toBeInstanceOf(PutFailed);
    expect((out as PutFailed).why).toMatch(/^its file ended after \d+ bytes of 4000000$/);
    expect(Date.now() - from).toBeLessThan(3_000);
  });

  const refuse = (res: ServerResponse): void => { res.writeHead(503).end('<Error><Code>SlowDown</Code><Message>words of its own</Message></Error>'); };
  it('a 503: its status and the name storage has for it, and nothing else it says', async () => {
    writeFileSync(path, Buffer.alloc(bytes));
    const { out } = await put({ path, bytes }, (req, res) => { req.resume(); req.on('end', () => refuse(res)); });
    expect(out).toEqual({ status: 503, code: 'SlowDown' });
  });

  it('a 503 that comes before the body: the same, or a broken connection when storage closes before it is read. Either may be tried again', async () => {
    writeFileSync(path, Buffer.alloc(bytes));
    const { out } = await put({ path, bytes }, (_req, res) => refuse(res));
    if (out instanceof PutFailed) expect(out.broke).toBe(true); else expect(out).toEqual({ status: 503, code: 'SlowDown' });
  });

  it('a connection that is reset: it may be tried again', async () => {
    writeFileSync(path, Buffer.alloc(bytes));
    const { out } = await put({ path, bytes }, (req) => { req.socket.destroy(); });
    expect(out).toMatchObject({ broke: true });
    expect((out as PutFailed).why).toMatch(/^the connection (?:failed \((?:ECONNRESET|EPIPE)\)|closed with no answer)$/);
  });
});

it('a tunnel that is cut in the TLS handshake, before storage hears of any request, may be tried again', async () => {
  const proxy = createServer();
  proxy.on('connect', (_req, client) => { client.on('error', () => undefined); client.write('HTTP/1.1 200 Connection established\r\n\r\n'); client.once('data', () => client.destroy()); });
  await new Promise<void>((r) => proxy.listen(0, '127.0.0.1', r));
  try {
    const err = await sendThroughProxy(`http://127.0.0.1:${String((proxy.address() as AddressInfo).port)}`, link, new Uint8Array(3), AbortSignal.timeout(2_000)).catch((e: unknown) => e);
    expect(err).toMatchObject({ message: 'proxy upload failed', broke: true });
  } finally { proxy.close(); }
});
