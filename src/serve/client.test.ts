import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { Blocked, KeyRefused, RecordingNotSent, RunnerClient, Unavailable } from './client.js';
import { serve } from './serve.js';

const KEY = `hoike_rnk_${'client'}Key0123456789`; // made up
const lease = { jobId: 'job_1', leaseId: 'lease_1' };
const runner = { version: '1.0.0' };
const claim = { runner, kinds: ['journey' as const], free: 1, waitMs: 0 };

let server: Server | undefined;
afterEach(() => { server?.closeAllConnections(); server?.close(); server = undefined; });

const listen = async (handler: Parameters<typeof createServer>[1]): Promise<string> => {
  server = createServer(handler);
  await new Promise<void>((r) => server!.listen(0, '127.0.0.1', r));
  return `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
};

const calls = (client: RunnerClient): Array<[string, () => Promise<unknown>]> => [
  ['claim', () => client.claim(claim)],
  ['heartbeat', () => client.heartbeat([lease])],
  ['events', () => client.events(lease, [])],
  ['release', () => client.release(runner)],
  ['sign-in-names', () => client.signInNames()],
  ['account', () => client.account()],
  ['reach', () => client.reach(0)],
  ['visitor-journey', () => client.visitorJourney()],
  ['session', () => client.session(lease, { have: [], answers: [], waitMs: 0 })],
];

describe('a Hoʻike that accepts and never answers', () => {
  it('ends every call as unavailable after its time limit', async () => {
    const baseUrl = await listen(() => undefined);
    const client = new RunnerClient({ baseUrl, key: KEY, timeouts: { callMs: 100, waitGraceMs: 100 } });
    for (const [name, call] of calls(client)) {
      await expect(call(), name).rejects.toMatchObject({ name: 'Unavailable', detail: 'no answer in time' });
    }
  });

  it('ends a call whose answer stops half way', async () => {
    const baseUrl = await listen((_req, res) => { res.writeHead(200, { 'content-type': 'application/json' }); res.write('{"jobs":'); });
    const client = new RunnerClient({ baseUrl, key: KEY, timeouts: { callMs: 100 } });
    await expect(client.heartbeat([lease])).rejects.toBeInstanceOf(Unavailable);
  });

  it('gives a long poll its wait on top of the limit', async () => {
    const baseUrl = await listen((_req, res) => { setTimeout(() => res.end(JSON.stringify({ status: 'none' })), 250); });
    const client = new RunnerClient({ baseUrl, key: KEY, timeouts: { callMs: 50, waitGraceMs: 100 } });
    await expect(client.claim({ ...claim, waitMs: 1_000 })).resolves.toMatchObject({ status: 'none' });
  });

  it('still ends at once, as before, when the runner itself stops', async () => {
    const baseUrl = await listen(() => undefined);
    const stop = new AbortController();
    const client = new RunnerClient({ baseUrl, key: KEY });
    const got = client.claim(claim, stop.signal);
    setTimeout(() => stop.abort(), 50);
    await expect(got).rejects.toMatchObject({ name: 'AbortError' });
  });
});

describe('a 401 or 403', () => {
  const answering = (status: number, body: string): RunnerClient =>
    new RunnerClient({ baseUrl: 'https://hoike.example.test', key: KEY, fetch: (async () => new Response(body, { status })) as typeof fetch });

  it('refuses the key only when Hoʻike’s own code says so', async () => {
    for (const body of [{ error: 'unauthorized' }, { error: 'key_revoked' }, { status: 'refused', code: 'key_revoked', message: 'revoked' }]) {
      for (const [name, call] of calls(answering(401, JSON.stringify(body)))) await expect(call(), name).rejects.toBeInstanceOf(KeyRefused);
    }
  });

  it('from anything else is something in the way, tried again', async () => {
    for (const [status, body] of [[403, '<html>Blocked by your network</html>'], [401, ''], [403, '{"error":"forbidden"}']] as const) {
      for (const [name, call] of calls(answering(status, body))) {
        const err = await call().catch((e: unknown) => e);
        expect(err, name).toBeInstanceOf(Blocked);
        expect(err, name).toBeInstanceOf(Unavailable);
      }
    }
  });

  it('does not stop the runner, which says what is wrong and keeps asking', async () => {
    const lines: string[] = [];
    const stop = new AbortController();
    let asks = 0;
    const client = new RunnerClient({
      baseUrl: 'https://hoike.example.test', key: KEY,
      fetch: (async () => { if (++asks === 3) stop.abort(); return new Response('<html>Blocked</html>', { status: 403 }); }) as typeof fetch,
    });
    await serve({ client, config: { concurrency: 1 }, version: '1.0.0', kinds: ['journey'], execute: async () => undefined, signal: stop.signal, sleep: async () => undefined, log: (l) => lines.push(l) });
    expect(asks).toBe(3);
    expect(lines.filter((l) => l.includes('something between this computer and Hoʻike is blocking it'))).toHaveLength(1);
  });
});

describe('the recording of a run', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hoike-send-'));
  const bytes = Buffer.alloc(3_000_000, 'film');
  const file = { path: join(dir, 'r.tar'), bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex'), startedAt: 7 };
  writeFileSync(file.path, bytes);
  afterAll(() => { rmSync(dir, { recursive: true, force: true }); });

  /** Hoʻike and its storage in one. */
  const both = async (o: { link?: number; put?: number | 'never' | Array<number | 'reset'> } = {}) => {
    const seen: Array<{ path: string; headers: Record<string, unknown>; body: Buffer }> = [];
    const url = await listen((req, res) => {
      const parts: Buffer[] = [];
      req.on('data', (b: Buffer) => parts.push(b)).on('end', () => {
        seen.push({ path: req.url ?? '', headers: req.headers, body: Buffer.concat(parts) });
        const { put } = o;
        if (req.method === 'PUT' && Array.isArray(put)) {
          const now = put.shift()!;
          if (now === 'reset') req.socket.destroy(); else res.writeHead(now).end(now === 200 ? '' : '<Error><Code>SlowDown</Code></Error>');
          return;
        }
        if (req.method === 'PUT') { if (put !== 'never' && !Array.isArray(put)) res.writeHead(put ?? 200).end(); return; }
        res.writeHead(o.link ?? 200, { 'content-type': 'application/json' }).end(JSON.stringify(o.link !== undefined ? { error: 'not_configured' } : {
          recordingId: 'rec_1', method: 'PUT', url: `${url}/put?sig=1`, headers: { 'content-type': 'application/x-tar', 'content-length': String(file.bytes), 'x-sum': 'abc' }, expiresAt: 9 }));
      });
    });
    return { client: new RunnerClient({ baseUrl: url, key: KEY }), seen };
  };

  it('is asked a link for, and is then put there once, whole, with the link’s headers and not the key', async () => {
    const { client, seen } = await both();
    await expect(client.sendRecording(lease, file, AbortSignal.timeout(10_000))).resolves.toBe('rec_1');
    expect(seen.map((s) => s.path)).toEqual(['/runner/v1/recording', '/put?sig=1']);
    expect(JSON.parse(seen[0]!.body.toString())).toMatchObject({ ...lease, contentType: 'application/x-tar', bytes: file.bytes, sha256: file.sha256, startedAt: 7 });
    expect(seen[0]!.body.toString()).not.toContain(dir);
    expect(seen[1]!.headers).toMatchObject({ 'content-type': 'application/x-tar', 'content-length': String(file.bytes), 'x-sum': 'abc' });
    expect(seen[1]!.headers['authorization']).toBeUndefined();
    expect(seen[1]!.body.equals(bytes)).toBe(true);
  });

  it('is refused, or not taken: each is its own reason, and neither is tried again', async () => {
    for (const [o, reason, calls_] of [[{ link: 501 }, 'refused', 1], [{ put: 403 }, 'upload_failed', 2]] as const) {
      const { client, seen } = await both(o);
      const err = await client.sendRecording(lease, file, AbortSignal.timeout(10_000)).then(() => undefined, (e: unknown) => e);
      expect(err).toBeInstanceOf(RecordingNotSent);
      expect([(err as RecordingNotSent).reason, seen.length]).toEqual([reason, calls_]);
      server!.closeAllConnections(); server!.close();
    }
  });

  it.each<[Array<number | 'reset'>, string | undefined]>([
    [[503, 200], undefined], [['reset', 200], undefined],
    [[503, 503, 200], 'storage answered 503 SlowDown; tried again: storage answered 503 SlowDown'], [[503, 403, 200], 'storage answered 503 SlowDown; tried again: storage answered 403 SlowDown'],
  ])('is tried once more, whole, after a broken connection or a 5xx: %j', async (put, why) => {
    const { client, seen } = await both({ put });
    const sent = client.sendRecording(lease, file, AbortSignal.timeout(10_000));
    if (why === undefined) await expect(sent).resolves.toBe('rec_1'); else await expect(sent).rejects.toThrow(`the recording could not be sent: ${why}`);
    expect(seen.map((s) => s.path)).toEqual(['/runner/v1/recording', '/put?sig=1', '/put?sig=1']);
    expect(seen[2]!.body.equals(bytes)).toBe(true);
  });

  it('is not tried again when its file is at fault', async () => {
    const { client, seen } = await both();
    await expect(client.sendRecording(lease, { ...file, path: join(dir, 'gone.tar') }, AbortSignal.timeout(10_000))).rejects.toThrow('the recording could not be sent: its file could not be opened (ENOENT)');
    expect(seen).toHaveLength(1);
  });

  it('is not tried again once its time is over', async () => {
    const { client, seen } = await both({ put: [503, 200] });
    await expect(client.sendRecording(lease, file, AbortSignal.timeout(300))).rejects.toMatchObject({ reason: 'upload_failed' });
    expect(seen).toHaveLength(2);
  });

  it('ends with its time, while storage says nothing', async () => {
    const { client } = await both({ put: 'never' });
    const from = Date.now();
    await expect(client.sendRecording(lease, file, AbortSignal.timeout(300))).rejects.toBeInstanceOf(Error);
    expect(Date.now() - from).toBeLessThan(3_000);
  });

  it('goes nowhere from Hoʻike’s own runner when it has no way out', async () => {
    const { client: _c, seen } = await both();
    const base = `http://127.0.0.1:${String((server!.address() as AddressInfo).port)}`;
    const client = new RunnerClient({ baseUrl: base.replace('127.0.0.1', 'localhost'), key: KEY, behindProxy: true });
    await expect(client.sendRecording(lease, file, AbortSignal.timeout(5_000))).rejects.toMatchObject({ reason: 'upload_failed' });
    expect(seen.map((s) => s.path)).toEqual(['/runner/v1/recording']);
  });
});
