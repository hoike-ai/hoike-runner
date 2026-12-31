import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { RunnerClient } from './client.js';

// What the runner says of itself to a Hoʻike from before `release` and `updateWait`: left out only after a refusal that names them, and tried again an hour later.
// A made-up key, and a fake Hoʻike.

const KEY = `hoike_rnk_${randomBytes(16).toString('hex')}`;
const INFO = { version: '0.1.0', source: 'a'.repeat(40), autoUpdate: true, release: 20261201000000 };

function hoike(answer: (runner: Record<string, unknown>) => { status: number; body: unknown }) {
  const sent: Array<Record<string, unknown>> = [];
  const fetch = (async (_url: string, init: RequestInit) => {
    const runner = (JSON.parse(String(init.body)) as { runner: Record<string, unknown> }).runner;
    sent.push(runner);
    const a = answer(runner);
    return new Response(JSON.stringify(a.body), { status: a.status });
  }) as unknown as typeof globalThis.fetch;
  return { fetch, sent };
}

const old = (runner: Record<string, unknown>) => ('release' in runner
  ? { status: 400, body: { error: 'invalid_request', message: 'runner: Unrecognized key(s) in object: \'release\'' } }
  : { status: 200, body: { status: 'none' } });

describe('what the runner says of itself', () => {
  it('to a Hoʻike that refuses `release` by name: asked again without it, and with it again an hour later', async () => {
    let t = 0;
    const h = hoike(old);
    const client = new RunnerClient({ baseUrl: 'https://hoike.example.com', key: KEY, fetch: h.fetch, now: () => t });
    const req = { runner: INFO, kinds: ['journey' as const], free: 1, waitMs: 0 };
    expect(await client.claim(req)).toEqual({ status: 'none' });
    expect(await client.claim(req)).toEqual({ status: 'none' });
    expect(h.sent.map((r) => 'release' in r)).toEqual([true, false, false]);
    t = 61 * 60_000;
    await client.claim(req);
    expect(h.sent.slice(3).map((r) => 'release' in r)).toEqual([true, false]);
  });

  it('to a Hoʻike that refuses `updateProblem` by name: asked again without it, so a runner is never refused for saying why it isn’t updated', async () => {
    const h = hoike((runner) => ('updateProblem' in runner
      ? { status: 400, body: { error: 'invalid_request', message: 'runner: Unrecognized key(s) in object: \'updateProblem\'' } }
      : { status: 200, body: { status: 'none' } }));
    const client = new RunnerClient({ baseUrl: 'https://hoike.example.com', key: KEY, fetch: h.fetch });
    const { release: _r, ...unnumbered } = INFO;
    expect(await client.claim({ runner: { ...unnumbered, updateProblem: 'GitHub can’t be reached' }, kinds: ['journey'], free: 1, waitMs: 0 })).toEqual({ status: 'none' });
    expect(h.sent.map((r) => 'updateProblem' in r)).toEqual([true, false]);
  });

  it('a refusal for any other reason is not taken for that: it says nothing of `release` from then on only when it is', async () => {
    let n = 0;
    const h = hoike(() => (++n === 1 ? { status: 400, body: { error: 'invalid_request', message: 'free: Number must be less than or equal to 100' } } : { status: 200, body: { status: 'none' } }));
    const client = new RunnerClient({ baseUrl: 'https://hoike.example.com', key: KEY, fetch: h.fetch });
    const req = { runner: INFO, kinds: ['journey' as const], free: 1, waitMs: 0 };
    await expect(client.claim(req)).rejects.toThrow();
    await client.claim(req);
    expect(h.sent.map((r) => 'release' in r)).toEqual([true, true]);
  });
});
