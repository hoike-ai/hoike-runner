import { describe, expect, it, vi } from 'vitest';
import { KeyRefused, RequestRefused, Unavailable } from '../serve/client.js';
import type { JobRun } from '../serve/serve.js';
import { CONTRACT_VERSION, type Job } from '../contract/index.js';
import { startRunner, type StartDeps } from './start.js';

const KEY = 'hoike_rnk_madeUpKey0123456789';
const argv = ['--hoike', 'https://hoike.example.com', '--app', 'http://localhost:3000'];

function setup(over: Partial<StartDeps> = {}) {
  const said: string[] = [];
  const order: string[] = [];
  const env: NodeJS.ProcessEnv = { HOIKE_RUNNER_KEY: KEY, PATH: '/bin' };
  const deps: StartDeps = {
    argv, env, version: '0.1.0', nodeVersion: '22.1.0',
    log: (l) => said.push(l), signal: new AbortController().signal,
    machine: { platform: 'darwin', env, home: '/h', isProgram: (p) => p.includes('Google Chrome'), versionOf: async () => 'agent-browser 0.45.1' },
    check: async () => { order.push('check'); return { ok: true }; },
    sleep: async () => undefined,
    client: () => ({
      claim: async () => { order.push('claim'); return { status: 'refused', code: 'key_revoked', message: 'This key was revoked.' }; },
      heartbeat: async () => ({ jobs: [] }),
      events: async () => ({ accepted: 0, repeated: 0, state: 'active' }),
    }),
    ...over,
  };
  return { said, order, env, run: () => startRunner(deps) };
}

describe('hoike-runner start', () => {
  it('asks for work only after the app has answered', async () => {
    let calls = 0;
    const t = setup();
    const order: string[] = [];
    const u = setup({
      check: async () => { order.push('check'); return ++calls < 3 ? { ok: false, problem: 'Nothing is answering.' } : { ok: true }; },
      client: () => ({
        claim: async () => { order.push('claim'); throw new KeyRefused(401); },
        heartbeat: async () => ({ jobs: [] }), events: async () => ({ accepted: 0, repeated: 0, state: 'active' }),
      }),
    });
    await u.run();
    expect(order).toEqual(['check', 'check', 'check', 'claim']);
    expect(t.said).toEqual([]);
  });

  it('says which build it is, and still tells Hoʻike its plain version', async () => {
    const sent: string[] = [];
    const t = setup({
      build: '0.1.0 (release 20261220224254, dab9076)',
      client: () => ({
        claim: async (req) => { sent.push(req.runner.version); throw new KeyRefused(401); },
        heartbeat: async () => ({ jobs: [] }), events: async () => ({ accepted: 0, repeated: 0, state: 'active' }),
      }),
    });
    await t.run();
    expect(t.said.join('\n')).toContain('Hoʻike runner 0.1.0 (release 20261220224254, dab9076). Testing http://localhost:3000');
    expect(sent).toEqual(['0.1.0']);
  });

  it('a run on a customer’s computer can be shown live and its recording sent: every call of the client is passed on', async () => {
    const abort = new AbortController();
    const asked: string[] = [];
    let given: JobRun | undefined;
    const job = { contract: CONTRACT_VERSION, jobId: 'jr_1', leaseId: 'l_1', kind: 'journey', target: { product: { id: 'p1' } }, work: { steps: [] } } as unknown as Job;
    let claims = 0;
    const t = setup({
      signal: abort.signal,
      execute: async (_job, run) => {
        given = run;
        asked.push(await run.sendRecording!({ path: '/r.tar', bytes: 1, sha256: 'a', startedAt: 1 }, abort.signal));
        await run.live!.ask(false, abort.signal);
        await run.live!.send({ seq: 1, at: 1, state: 'shown' }, abort.signal);
        abort.abort();
      },
      client: () => ({
        claim: async () => { if (claims++ === 0) return { status: 'job', job } as never; throw new KeyRefused(401); },
        heartbeat: async () => ({ jobs: [] }), events: async () => ({ accepted: 1, repeated: 0, state: 'active' }),
        sendRecording: async (lease) => { asked.push(lease.jobId); return 'rec_1'; },
        live: async () => { asked.push('live'); return { state: 'active', watching: true }; },
        frame: async () => { asked.push('frame'); return { state: 'active', watching: true }; },
      }),
    });
    await t.run();
    expect(given, t.said.join('\n')).toBeDefined();
    expect(asked).toEqual(['jr_1', 'rec_1', 'live', 'frame']);
  });

  it('checks again before each time it asks', async () => {
    let claims = 0;
    const order: string[] = [];
    const t = setup({
      check: async () => { order.push('check'); return { ok: true }; },
      client: () => ({
        claim: async () => { order.push('claim'); if (++claims < 3) return { status: 'none' }; throw new KeyRefused(401); },
        heartbeat: async () => ({ jobs: [] }), events: async () => ({ accepted: 0, repeated: 0, state: 'active' }),
      }),
    });
    await t.run();
    expect(order.filter((x) => x === 'claim')).toHaveLength(3);
    order.forEach((x, i) => { if (x === 'claim') expect(order[i - 1]).toBe('check'); });
  });

  it('names the secrets the product’s roles need that this runner lacks, and never a value', async () => {
    const t = setup({
      client: () => ({
        claim: async () => { throw new KeyRefused(401); },
        heartbeat: async () => ({ jobs: [] }), events: async () => ({ accepted: 0, repeated: 0, state: 'active' }),
        signInNames: async () => [{ product: 'books', role: 'admin', roleName: 'Admin', names: ['admin_email', 'admin_password'], addresses: [{ site: 'https://books.test', main: true }], sites: [] }],
      }),
    });
    t.env['HOIKE_SECRET_ADMIN_EMAIL'] = 'admin@books.test';
    await t.run();
    expect(t.said.filter((l) => l.startsWith('Missing'))).toEqual(['Missing: admin_password, needed by Admin (books). Run hoike-runner secrets set --role admin --product books']);
    expect(t.said.filter((l) => l.startsWith('Not confirmed'))).toEqual(['Not confirmed: Admin (books) can’t sign in on https://books.test until you say those sites are yours. Run hoike-runner secrets confirm --role admin --product books']);
    expect(t.said.join('\n')).not.toContain('admin@books.test');
  });

  it('starts all the same when Hoʻike can’t say what the roles need', async () => {
    const t = setup({
      client: () => ({
        claim: async () => { throw new KeyRefused(401); },
        heartbeat: async () => ({ jobs: [] }), events: async () => ({ accepted: 0, repeated: 0, state: 'active' }),
        signInNames: async () => { throw new Unavailable('status 404'); },
      }),
    });
    expect(await t.run()).toBe(77);
    expect(t.said.filter((l) => l.startsWith('Missing'))).toEqual([]);
  });

  it('says it is connected at the first answer from Hoʻike, once', async () => {
    let claims = 0;
    const t = setup({
      client: () => ({
        claim: async () => { if (++claims < 3) return { status: 'none' }; throw new KeyRefused(401); },
        heartbeat: async () => ({ jobs: [] }), events: async () => ({ accepted: 0, repeated: 0, state: 'active' }),
      }),
    });
    await t.run();
    expect(t.said.filter((l) => l.startsWith('Connected'))).toEqual(['Connected to https://hoike.example.com. Waiting for work; leave this window open. Press Ctrl+C to stop.']);
  });

  it('says so when Hoʻike can’t be reached', async () => {
    let claims = 0;
    const t = setup({
      client: () => ({
        claim: async () => { if (++claims < 3) throw new Unavailable('TypeError'); throw new KeyRefused(401); },
        heartbeat: async () => ({ jobs: [] }), events: async () => ({ accepted: 0, repeated: 0, state: 'active' }),
      }),
    });
    await t.run();
    expect(t.said.filter((l) => l.includes('Can’t reach https://hoike.example.com'))).toHaveLength(1);
  });

  it('runners off: one plain line, said again only when the reason changes', async () => {
    const off = () => new RequestRefused(404, 'runners_off');
    const down = () => new Unavailable('TypeError');
    const answers: Array<(() => Error) | 'none'> = [off, off, off, down, down, 'none', 'none', off, () => new KeyRefused(401)];
    const t = setup({
      client: () => ({
        claim: async () => { const a = answers.shift()!; if (a === 'none') return { status: 'none' }; throw a(); },
        heartbeat: async () => ({ jobs: [] }), events: async () => ({ accepted: 0, repeated: 0, state: 'active' }),
      }),
    });
    expect(await t.run()).toBe(77);
    const after = t.said.slice(1).map((l) => (/isn’t accepting runners/.test(l) ? 'off' : /Can’t reach/.test(l) ? 'down' : /^Connected/.test(l) ? 'ok' : /refused this runner’s key.*in Hoʻike, on Runners/.test(l) ? 'key' : l));
    expect(after).toEqual(['off', 'down', 'ok', 'off', 'key']);
    expect(t.said.join('\n')).not.toMatch(/claim failed|RequestRefused/);
  });

  it('a refused key: says what to do, exit 77', async () => {
    const t = setup({ client: () => ({ claim: async () => { throw new KeyRefused(401); }, heartbeat: async () => ({ jobs: [] }), events: async () => ({ accepted: 0, repeated: 0, state: 'active' }) }) });
    expect(await t.run()).toBe(77);
    expect(t.said.at(-1)).toMatch(/refused this runner’s key.*new one/);
  });
  it('a revoked key: the same', async () => {
    expect(await setup().run()).toBe(77);
  });
  it('a runner that installed a new release ends with 75, for whoever started it to start the new one', async () => {
    const offer = { package: `https://codeload.github.com/hoike-ai/hoike-runner/tar.gz/${'c'.repeat(40)}`, source: 'b'.repeat(40) };
    const t = setup({
      source: 'a'.repeat(40),
      updates: { auto: () => true, manual: 'hoike-runner update', install: async (o) => ({ kind: 'installed', source: o.source }) },
      client: () => ({ claim: async () => ({ status: 'none', update: offer }), heartbeat: async () => ({ jobs: [] }), events: async () => ({ accepted: 0, repeated: 0, state: 'active' }) }),
    });
    expect(await t.run()).toBe(75);
    expect(t.said).toContain(`updating to ${offer.source}`);
  });
  it('a runner too old whose update fails goes on: it says why, with the command, and asks again', async () => {
    let claims = 0;
    const offer = { package: `https://codeload.github.com/hoike-ai/hoike-runner/tar.gz/${'c'.repeat(40)}`, source: 'b'.repeat(40) };
    const t = setup({
      source: 'a'.repeat(40),
      updates: { auto: () => true, manual: "hoike-runner update --product 'shop'", jitterMs: () => 0, install: async () => ({ kind: 'failed', why: 'npm error ENOSPC' }) },
      client: () => ({
        // Refused as too old, which the failed update doesn't end; then its key is refused, which does.
        claim: async (req) => {
          if (++claims === 2) { expect(req.runner.updateProblem).toContain('ENOSPC'); throw new KeyRefused(401); }
          return { status: 'refused', code: 'runner_too_old', message: 'This runner is too old.', update: offer };
        },
        heartbeat: async () => ({ jobs: [] }), events: async () => ({ accepted: 0, repeated: 0, state: 'active' }),
      }),
    });
    expect(await t.run()).toBe(77);
    expect(claims).toBe(2);
    expect(t.said.find((l) => l.includes('npm error ENOSPC'))).toContain("hoike-runner update --product 'shop'");
  });
  it('says it is up to date when Hoʻike offers nothing newer', async () => {
    let n = 0;
    const t = setup({
      source: 'a'.repeat(40),
      client: () => ({ claim: async () => { if (++n > 1) throw new KeyRefused(401); return { status: 'none' }; }, heartbeat: async () => ({ jobs: [] }), events: async () => ({ accepted: 0, repeated: 0, state: 'active' }) }),
    });
    await t.run();
    expect(t.said).toContain('This runner is up to date (release aaaaaaaaaaaa).');
  });
  it('a runner that is too old: says to copy the command again', async () => {
    const t = setup({ client: () => ({ claim: async () => ({ status: 'refused', code: 'runner_too_old', message: 'This runner is too old.' }), heartbeat: async () => ({ jobs: [] }), events: async () => ({ accepted: 0, repeated: 0, state: 'active' }) }) });
    const code = await Promise.race([t.run(), new Promise((r) => setTimeout(() => r('still going'), 2000))]);
    expect(code).toBe(1);
    expect(t.said.at(-1)).toMatch(/too old/);
  });

  it('no Chrome: exit 78, and Hoʻike is never called', async () => {
    const client = vi.fn();
    const t = setup({ client, machine: { platform: 'darwin', env: {}, home: '/h', isProgram: () => false, versionOf: async () => 'agent-browser 0.45.1' } });
    expect(await t.run()).toBe(78);
    expect(t.said.join('\n')).toMatch(/Chrome isn’t installed/);
    expect(client).not.toHaveBeenCalled();
  });
  it('wrong agent-browser: exit 78, and Hoʻike is never called', async () => {
    const client = vi.fn();
    const t = setup({ client, machine: { platform: 'darwin', env: {}, home: '/h', isProgram: () => true, versionOf: async () => 'agent-browser 0.20.0' } });
    expect(await t.run()).toBe(78);
    expect(client).not.toHaveBeenCalled();
  });
  it('an old Node: says which one it needs', async () => {
    const t = setup({ nodeVersion: '18.19.0' });
    expect(await t.run()).toBe(78);
    expect(t.said.join('\n')).toMatch(/needs Node 22.*18\.19\.0/);
  });

  it('hands the browser the Chrome it found, and takes the key out of the environment', async () => {
    const t = setup();
    await t.run();
    expect(t.env['AGENT_BROWSER_EXECUTABLE_PATH']).toBe('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome');
    expect(t.env['CHROME_PATH']).toBe(t.env['AGENT_BROWSER_EXECUTABLE_PATH']);
    expect(t.env['HOIKE_RUNNER_KEY']).toBeUndefined();
  });
  it('never prints the key', async () => {
    const t = setup();
    await t.run();
    expect(t.said.length).toBeGreaterThan(0);
    expect(t.said.join('\n')).not.toContain(KEY);
  });
  it('--watch says once where the page is, on the terminal alone, and closes it when it ends', async () => {
    const announced: string[] = [];
    const t = setup({ argv: [...argv, '--watch'], announce: (l) => announced.push(l) });
    expect(await t.run()).toBe(77);
    expect(announced).toEqual([expect.stringMatching(/^Watch runs on this computer: http:\/\/127\.0\.0\.1:\d+\/[\w-]{43}$/)]);
    expect(t.said.join('\n')).not.toContain('127.0.0.1');
    await expect(fetch(announced[0]!.split(' ').at(-1)!)).rejects.toThrow();
  });
  it('without --watch there is no page', async () => {
    const announced: string[] = [];
    const t = setup({ announce: (l) => announced.push(l) });
    await t.run();
    expect(announced).toEqual([]);
    expect(t.said.join('\n')).not.toContain('Watch runs');
  });
  it('Hoʻike’s own runner takes no --watch', async () => {
    const client = vi.fn();
    const announced: string[] = [];
    const t = setup({ client, argv: [...argv, '--watch'], announce: (l) => announced.push(l) });
    t.env['HOIKE_RUNNER_TYPE'] = 'hosted';
    expect(await t.run()).toBe(78);
    expect(t.said.join('\n')).toMatch(/takes no --watch/);
    expect(announced).toEqual([]);
    expect(client).not.toHaveBeenCalled();
  });
  it('a settings file that can’t be read stops it before it connects', async () => {
    const client = vi.fn();
    const t = setup({ client });
    t.env['HOIKE_RUNNER_SETTINGS'] = import.meta.dirname; // a folder, not a file
    expect(await t.run()).toBe(78);
    expect(t.said.join('\n')).toMatch(/settings file/);
    expect(client).not.toHaveBeenCalled();
  });
});
