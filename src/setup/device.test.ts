import { describe, expect, it } from 'vitest';
import { deviceSignIn, SetupProblem, type DeviceDeps } from './device.js';

const HOIKE = new URL('https://hoike.example.com');
const STARTED = { device_code: 'dc', user_code: 'BCDF-GHJK', verification_uri: 'https://hoike.example.com/device', verification_uri_complete: 'https://hoike.example.com/device?code=BCDF-GHJK', expires_in: 600, interval: 5 };
const APPROVED = { product: { id: 'prd_1', key: 'shop', name: 'Shop' }, access_token: 'hoike_rnk_madeUpKey0123456789', token_type: 'Bearer', app_url: 'http://localhost:3000' };

/** Answers the token polls in order, after the code. Records each wait. */
function run(polls: Array<{ status?: number; body: unknown }>, started: unknown = STARTED, more: Partial<DeviceDeps> = {}) {
  const waits: number[] = [];
  const said: string[] = [];
  const opened: string[] = [];
  const sent: Array<Record<string, string>> = [];
  let t = 0;
  const deps: DeviceDeps = {
    hoike: HOIKE, product: 'shop', deviceName: 'laptop', say: (l) => said.push(l), openBrowser: (u) => opened.push(u),
    sleep: async (ms) => { waits.push(ms); t += ms; }, now: () => t,
    fetch: (async (url: URL | string, init?: RequestInit) => {
      sent.push(Object.fromEntries(new URLSearchParams(String(init?.body))));
      if (new URL(String(url)).pathname === '/device/code') return Response.json(started);
      const next = polls.shift();
      if (next === undefined) throw new Error('polled too often');
      return Response.json(next.body, { status: next.status ?? 400 });
    }) as typeof fetch,
    ...more,
  };
  return { go: () => deviceSignIn(deps), waits, said, opened, sent };
}

describe('the device sign-in', () => {
  it('shows the code, opens the page, asks every interval, and gets the key and the app’s address', async () => {
    const r = run([{ body: { error: 'authorization_pending' } }, { status: 200, body: APPROVED }]);
    expect(await r.go()).toEqual({ product: { id: 'prd_1', key: 'shop', name: 'Shop' }, runner: { key: APPROVED.access_token, appUrl: 'http://localhost:3000/' } });
    expect(r.said[0]).toBe('Your code: BCDF-GHJK');
    expect(r.opened).toEqual(['https://hoike.example.com/device?code=BCDF-GHJK']);
    expect(r.waits).toEqual([5000, 5000]);
    expect(r.sent[0]).toEqual({ client_id: 'hoike-runner', device_name: 'laptop', product: 'shop' });
    expect(r.sent[1]).toEqual({ client_id: 'hoike-runner', grant_type: 'urn:ietf:params:oauth:grant-type:device_code', device_code: 'dc' });
    expect(r.said.join('\n')).not.toContain('hoike_rnk_');
  });

  it('says the code and where to enter it before trying a browser, for a computer that has none', async () => {
    const r = run([{ status: 200, body: APPROVED }], STARTED, { openBrowser: () => { throw new Error('no browser'); } });
    await expect(r.go()).rejects.toThrow('no browser');
    expect(r.said[0]).toBe('Your code: BCDF-GHJK');
    expect(r.said[1]).toContain('go to https://hoike.example.com/device on any computer or phone');
  });

  it('with agent and no runner, asks for Claude Code’s access alone and gets its token', async () => {
    const token = `hoike_${'pat'}_${'Q'.repeat(43)}`; // made up
    const r = run([{ status: 200, body: { product: APPROVED.product, mcp_token: token, mcp_token_expires_at: '2027-03-16T00:00:00.000Z' } }], STARTED, { runner: false, agent: true });
    expect(await r.go()).toEqual({ product: APPROVED.product, agent: { token } });
    expect(r.sent[0]).toEqual({ client_id: 'hoike-runner', device_name: 'laptop', product: 'shop', runner: '0', agent: '1' });
    expect(r.said.join('\n')).not.toContain('hoike_pat_');
  });

  it('takes no token it didn’t ask for or that isn’t one, and passes on why there is none', async () => {
    expect((await run([{ status: 200, body: { ...APPROVED, mcp_token: `hoike_${'pat'}_${'Q'.repeat(43)}` } }]).go()).agent).toBeUndefined();
    expect((await run([{ status: 200, body: { ...APPROVED, mcp_token: 'not\na token' } }], STARTED, { agent: true }).go()).agent).toBeUndefined();
    expect((await run([{ status: 200, body: { ...APPROVED, mcp_refused: 'Too many\u001b[2J tokens.' } }], STARTED, { agent: true }).go()).agent).toEqual({ refused: 'Too many [2J tokens.' });
  });

  it('refuses an app address with a control character in it, and keeps the address as a URL writes it', async () => {
    for (const app_url of ['http://localhost:3000/\nExecStart=/bin/sh -c "touch /tmp/s2-pwned"\n#', 'http://localhost:3000/\r', 'http://local\thost:3000', 'http://localhost:3000/\u0000']) {
      await expect(run([{ status: 200, body: { ...APPROVED, app_url } }]).go(), JSON.stringify(app_url)).rejects.toBeInstanceOf(SetupProblem);
    }
    expect((await run([{ status: 200, body: { ...APPROVED, app_url: 'HTTP://LocalHost:3000' } }]).go()).runner?.appUrl).toBe('http://localhost:3000/');
  });

  it('waits longer after slow_down, as long as Hoʻike says', async () => {
    const r = run([{ body: { error: 'slow_down', interval: 10 } }, { body: { error: 'slow_down' } }, { status: 200, body: APPROVED }]);
    await r.go();
    expect(r.waits).toEqual([5000, 10000, 15000]);
  });

  it('stops when the code has run out, by Hoʻike’s word or its own clock', async () => {
    await expect(run([{ body: { error: 'expired_token' } }]).go()).rejects.toThrow(/ran out/);
    const pending = Array.from({ length: 200 }, () => ({ body: { error: 'authorization_pending' } }));
    const r = run(pending, { ...STARTED, expires_in: 60 });
    await expect(r.go()).rejects.toThrow(/ran out/);
    expect(r.waits.length).toBeLessThanOrEqual(13);
  });

  it('stops when the request was turned down, or the code was used already', async () => {
    await expect(run([{ body: { error: 'access_denied', error_description: 'The request was turned down in Hoʻike.' } }]).go()).rejects.toThrow('Not approved: The request was turned down in Hoʻike.');
    await expect(run([{ body: { error: 'invalid_grant', error_description: 'This sign-in was used already. Run setup again.' } }]).go()).rejects.toThrow(/used already/);
  });

  it('S1 N4: a code used twice says the key it gave out was revoked, and to run setup again, once', async () => {
    const desc = 'This sign-in was used already, so Hoʻike revoked the runner key it gave out. Run setup again for a new one.';
    const err = (await run([{ body: { error: 'invalid_grant', error_description: desc } }]).go().catch((e: unknown) => e)) as Error;
    expect(err.message).toMatch(/revoked the runner key/);
    expect(err.message.match(/again/g)).toHaveLength(1);
  });

  it('prints nothing a terminal would act on from what the server says', async () => {
    const r = run([{ body: { error: 'access_denied', error_description: 'no\u001b]0;pwned\u0007 way' } }], { ...STARTED, user_code: 'BCDF\u001b[2J-GHJK' });
    const err = await r.go().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SetupProblem);
    expect((err as Error).message).not.toMatch(/\p{C}/u);
    expect(r.said.join('\n')).not.toMatch(/\u001b/);
  });

  it('refuses an answer that is not a runner key', async () => {
    await expect(run([{ status: 200, body: { ...APPROVED, access_token: 'something-else' } }]).go()).rejects.toThrow(/not understood/);
  });

  it('says plainly when Hoʻike there signs no computers in', async () => {
    const r = run([], {});
    await expect(r.go()).rejects.toThrow(/didn’t start a sign-in/);
  });
});
