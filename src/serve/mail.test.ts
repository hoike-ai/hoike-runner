import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { CONTRACT_VERSION, inboxRequestSchema, readOnlyRules, type InboxRequest, type Job } from '../contract/index.js';
import type { InboxWant } from '../control/step-schema.js';
import { RunnerClient } from './client.js';
import { serve } from './serve.js';

// A job's question for its mail, over HTTP to a Hoʻike that is a stand-in: asked with the lease alone, again until there is an answer, and never after the lease is gone.

const KEY = 'hoike_rnk_0123456789abcdefghij';
const servers: http.Server[] = [];
afterEach(async () => { for (const s of servers.splice(0)) { s.closeAllConnections(); await new Promise((r) => s.close(r)); } });

/** One job whose executor asks for `want`; `inbox` answers each question. */
async function ask(want: InboxWant, inbox: (q: InboxRequest, n: number) => { status?: number; body: unknown }, mailTotalMs = 3_000) {
  const questions: InboxRequest[] = [];
  const raw: unknown[] = [];
  const events: string[] = [];
  const job = {
    contract: CONTRACT_VERSION, jobId: 'job1', leaseId: 'lease1', kind: 'journey', capture: 'light', maxSeconds: 60,
    target: { product: { id: 'p' }, environment: { id: 'e', name: 's' }, baseUrl: 'https://x.test/', baseUrls: { web: 'https://x.test/' }, allowedOrigins: ['https://x.test'], refusedHosts: [] },
    signIn: { how: 'visitor', role: 'anonymous' }, safety: { writes: 'none', rules: readOnlyRules(['https://x.test']) }, browser: { device: 'Desktop' },
    work: { journeyId: 'j', name: 'j', role: 'anonymous', window: {}, templates: { tag: 'hk000001' }, checks: [], steps: [{ event: { kind: 'navigate', payload: '/' } }] },
  } as unknown as Job;
  const server = http.createServer((req, res) => {
    let text = '';
    req.on('data', (d: Buffer) => { text += d.toString(); }).on('end', () => {
      const body = JSON.parse(text) as { jobs?: Array<{ jobId: string; leaseId: string }>; events?: Array<{ type: string }> };
      const say = (status: number, json: unknown): void => { res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(json)); };
      const path = (req.url ?? '').split('/').at(-1);
      if (path === 'claim') return say(200, { status: 'job', job, heartbeatSeconds: 15, leaseExpiresAt: Date.now() + 60_000 });
      if (path === 'heartbeat') return say(200, { jobs: (body.jobs ?? []).map((j) => ({ ...j, state: 'active' })) });
      if (path === 'events') { events.push(...(body.events ?? []).map((e) => e.type)); return say(200, { accepted: 1, repeated: 0, state: 'active' }); }
      if (path !== 'inbox') return say(404, {});
      raw.push(body);
      questions.push(inboxRequestSchema.parse(body));
      const a = inbox(questions.at(-1)!, questions.length);
      say(a.status ?? 200, a.body);
    });
  });
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  let got: string | Error | undefined;
  let lost: boolean | undefined;
  await serve({
    client: new RunnerClient({ baseUrl: `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`, key: KEY }), config: { concurrency: 1 }, version: '1.0.0', kinds: ['journey'], signal: new AbortController().signal,
    stopAfterJobs: 1, retry: { attempts: 3, baseMs: 1 }, sleep: (ms) => new Promise((r) => setTimeout(r, Math.min(ms, 20))), mailTotalMs,
    execute: async (_job, run) => {
      got = await run.mail!(want).catch((e: unknown) => e as Error);
      lost = run.lost;
      if (!run.lost) await run.emit({ contract: CONTRACT_VERSION, jobId: 'job1', type: 'finished', at: 1, status: 'passed', summary: { steps: 0 }, usage: { browserSeconds: 0, bytesCaptured: 0, bytesUploaded: 0, picturesTaken: 0, picturesKept: 0, bytesRecorded: 0 } });
    },
  });
  return { got, lost, questions, raw, events };
}
const says = (got: string | Error | undefined): string => (got as Error).message;

describe('a job asks for its mail', () => {
  it('with its lease and no address, one question however often it asks, until the mail is there', async () => {
    const { got, questions, raw } = await ask({ want: 'link', path: '/verify' }, (_q, n) => (n === 1 ? { body: { state: 'waiting' } } : n === 2 ? { status: 503, body: {} } : { body: { state: 'found', value: 'https://x.test/verify?t=1' } }));
    expect(got).toBe('https://x.test/verify?t=1');
    expect(questions).toHaveLength(3);
    expect(new Set(questions.map((q) => q.ask)).size).toBe(1);
    expect(Object.keys(raw[0] as object).sort()).toEqual(['ask', 'contract', 'jobId', 'leaseId', 'path', 'waitMs', 'want']);
    expect(questions[0]).toMatchObject({ jobId: 'job1', leaseId: 'lease1' });
  });

  it('no mail in time, a mail it can’t use, and a Hoʻike that doesn’t answer: each says why', async () => {
    expect(says((await ask({ want: 'code' }, () => ({ body: { state: 'waiting' } }), 150)).got)).toMatch(/no mail with a code came to the test account’s address/);
    expect(says((await ask({ want: 'code' }, () => ({ body: { state: 'refused', reason: 'The mail has two codes.' } }))).got)).toBe('The mail has two codes.');
    expect(says((await ask({ want: 'code' }, () => ({ status: 503, body: {} }), 150)).got)).toMatch(/Hoʻike could not be asked for the code in the mail/);
  });

  it('a lease that ended or moved to another runner gets nothing, and the job stops there', async () => {
    for (const a of [{ body: { state: 'lost' } }, { status: 409, body: { error: 'lease_lost' } }]) {
      const { got, lost, questions, events } = await ask({ want: 'code' }, () => a);
      expect(got).toBeInstanceOf(Error);
      expect([lost, questions.length, events]).toEqual([true, 1, []]);
    }
  });
});
