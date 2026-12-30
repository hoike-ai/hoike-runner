import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { Blocked, KeyRefused, RunnerClient, Unavailable } from './client.js';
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
