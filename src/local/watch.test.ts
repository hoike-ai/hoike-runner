import http from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import type { CapturedFrame } from '../capture/index.js';
import { startWatch, type Watch } from './watch.js';

// The page of `start --watch`: who it answers, what it answers with, and what a viewer is sent.

interface Answer { status: number; headers: http.IncomingHttpHeaders; body: string }

const ask = (address: string, over: { method?: string; path?: string; headers?: Record<string, string> } = {}): Promise<Answer> => new Promise((resolve, reject) => {
  const u = new URL(address);
  const req = http.request({ host: u.hostname, port: u.port, path: over.path ?? u.pathname, method: over.method ?? 'GET', headers: over.headers ?? {}, agent: false }, (res) => {
    let body = '';
    res.setEncoding('utf8').on('data', (d: string) => { body += d; }).on('end', () => resolve({ status: res.statusCode!, headers: res.headers, body }));
  });
  req.on('error', reject);
  req.end();
});

/** The messages of the stream, as they come. */
async function watching(address: string): Promise<{ messages: Array<Record<string, unknown>>; close(): void }> {
  const messages: Array<Record<string, unknown>> = [];
  const req = http.get(`${address}/frames`, { agent: false });
  await new Promise<void>((resolve, reject) => {
    req.on('error', reject).on('response', (res) => {
      let buffer = '';
      res.setEncoding('utf8').on('data', (d: string) => {
        buffer += d;
        for (let end = buffer.indexOf('\n\n'); end >= 0; end = buffer.indexOf('\n\n')) {
          messages.push(JSON.parse(buffer.slice('data: '.length, end)) as Record<string, unknown>);
          buffer = buffer.slice(end + 2);
        }
      });
      resolve();
    });
  });
  return { messages, close: () => req.destroy() };
}

const until = async (what: () => boolean): Promise<void> => {
  for (const end = Date.now() + 3_000; !what();) {
    if (Date.now() > end) throw new Error('waited in vain');
    await new Promise((r) => setTimeout(r, 10));
  }
};

const frame = (seq: number): CapturedFrame => ({ seq, at: seq, width: 1, height: 1, jpeg: new Uint8Array([seq]) });
const jpeg = (seq: number): string => Buffer.from([seq]).toString('base64');

let watch: Watch | undefined;
afterEach(async () => { await watch?.close(); watch = undefined; });

describe('the watch page', () => {
  it('is on this computer only, at a path of 32 random bytes that another start does not share', async () => {
    watch = await startWatch();
    expect(watch.address).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/[\w-]{43}$/);
    const other = await startWatch();
    expect(new URL(other.address).pathname).not.toBe(new URL(watch.address).pathname);
    await other.close();
  });

  it('answers the page with headers that keep it to itself', async () => {
    watch = await startWatch();
    const page = await ask(watch.address);
    expect(page.status).toBe(200);
    expect(page.headers['cache-control']).toBe('no-store');
    expect(page.headers['x-content-type-options']).toBe('nosniff');
    expect(page.headers['referrer-policy']).toBe('same-origin');
    expect(page.headers['content-security-policy']).toMatch(/default-src 'none'.*frame-ancestors 'none'.*base-uri 'none'/);
    expect(page.headers['content-security-policy']).not.toMatch(/script-src 'unsafe-inline'/);
    expect(page.headers['access-control-allow-origin']).toBeUndefined();
    expect(page.body).toContain('Signing in…');
    expect(page.body).toContain('Picture held while a secret is on the page');
    // Its own origin, when a browser says it.
    expect((await ask(watch.address, { headers: { origin: new URL(watch.address).origin } })).status).toBe(200);
  });

  it('answers every miss with 404 and no body', async () => {
    watch = await startWatch();
    const u = new URL(watch.address);
    const misses = [
      { headers: { host: 'evil.example' } }, { headers: { host: `localhost:${u.port}` } }, { headers: { origin: 'https://evil.example' } }, { headers: { origin: 'null' } },
      { path: '/' }, { path: `${u.pathname.slice(0, -1)}` }, { path: `${u.pathname}/` }, { path: `${u.pathname}?x=1` },
      { method: 'POST' }, { method: 'PUT' }, { method: 'DELETE' }, { method: 'HEAD' }, { method: 'OPTIONS' },
    ];
    for (const miss of misses) {
      for (const path of [miss.path ?? u.pathname, miss.path ?? `${u.pathname}/frames`]) {
        const answer = await ask(watch.address, { ...miss, path });
        expect([answer.status, answer.body], `${JSON.stringify(miss)} ${path.slice(u.pathname.length)}`).toEqual([404, '']);
      }
    }
  });

  it('is gone once closed', async () => {
    watch = await startWatch();
    const { address } = watch;
    const viewer = await watching(address);
    await watch.close();
    watch = undefined;
    await expect(ask(address)).rejects.toThrow(/ECONNREFUSED|ECONNRESET/);
    viewer.close();
  });

  it('sends a viewer each run by name and step, its newest picture at once, and says when it is over', async () => {
    watch = await startWatch();
    const run = watch.run({ name: 'Check out', steps: 3, state: 'sign_in' });
    const early = await watching(watch.address);
    await until(() => early.messages.length === 1);
    expect(early.messages[0]).toEqual({ id: 1, name: 'Check out', steps: 3, state: 'sign_in' });
    run.state('shown');
    run.step(1);
    run.frame(frame(1));
    run.frame(frame(2));
    await until(() => early.messages.at(-1)?.['jpeg'] === jpeg(2));
    // The page stands still: one who comes now has the picture all the same.
    const late = await watching(watch.address);
    await until(() => late.messages.length === 1);
    expect(late.messages[0]).toEqual({ id: 1, name: 'Check out', steps: 3, step: 2, state: 'shown', jpeg: jpeg(2) });
    // One older than what is shown is let go.
    run.frame(frame(1));
    run.state('held');
    await until(() => late.messages.at(-1)?.['state'] === 'held');
    expect(late.messages.at(-1)).toMatchObject({ jpeg: jpeg(2) });
    // Nothing of the page during a sign-in, not even the picture from before it.
    run.state('sign_in');
    run.frame(frame(3));
    await until(() => late.messages.at(-1)?.['state'] === 'sign_in');
    expect(late.messages.at(-1)).not.toHaveProperty('jpeg');
    run.end();
    await until(() => late.messages.at(-1)?.['gone'] === true);
    const after = await watching(watch.address);
    await new Promise((r) => setTimeout(r, 50));
    expect(after.messages).toEqual([]);
    for (const v of [early, late, after]) v.close();
  });
});
