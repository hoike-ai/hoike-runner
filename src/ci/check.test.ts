import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { runCheck, type CheckDeps } from './check.js';
import { writeComment } from './comment.js';
import { changedFiles, pullJobOf } from './job.js';

const HEAD = 'a'.repeat(40);
const BASE = 'b'.repeat(40);
const MERGE = 'c'.repeat(40);
const folder = mkdtempSync(join(tmpdir(), 'check-'));
afterAll(() => rmSync(folder, { recursive: true, force: true }));

const eventFile = (over: Record<string, unknown> = {}): string => {
  const path = join(folder, `event-${String(Math.random()).slice(2)}.json`);
  writeFileSync(path, JSON.stringify({
    pull_request: {
      number: 7, title: 'Fix the cart', draft: false, user: { login: 'mele' },
      head: { sha: HEAD, repo: { full_name: 'acme/shop' } }, base: { sha: BASE, repo: { full_name: 'acme/shop' } }, ...over,
    },
  }));
  return path;
};
const actions = (over: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv => ({
  GITHUB_ACTIONS: 'true', GITHUB_EVENT_PATH: eventFile(), GITHUB_REPOSITORY: 'acme/shop',
  ACTIONS_ID_TOKEN_REQUEST_URL: 'https://ci.example.test/token?v=1', ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'request', ...over,
});

interface Sent { method: string; url: string; headers: Record<string, string>; body?: Record<string, unknown> }
type Answer = [number, unknown] | 'unreachable';

/** A Hoʻike that answers in turn: each list's last answer repeats. */
function world(answers: { start?: Answer[]; read?: Answer[] } = {}, env: NodeJS.ProcessEnv = actions()) {
  const sent: Sent[] = [];
  const said: string[] = [];
  const start = answers.start ?? [[200, { id: 'pck_1', state: 'waiting', token: 'read-token', reportedByHost: false }]];
  const read = answers.read ?? [[200, { state: 'finished', conclusion: 'success', summary: '### passed' }]];
  const next = (list: Answer[]): Response => {
    const answer = list.length > 1 ? list.shift()! : list[0]!;
    if (answer === 'unreachable') throw new TypeError('fetch failed');
    return new Response(JSON.stringify(answer[1]), { status: answer[0] });
  };
  let at = 0;
  const deps: CheckDeps = {
    env, version: '1.0.0', say: (l) => said.push(l), now: () => at, sleep: async (ms) => { at += ms; },
    git: (args) => (args[0] === 'merge-base' ? `${MERGE}\n` : 'src/cart.ts\0docs/a b.md\0'),
    fetch: (async (input: string | URL, init: RequestInit = {}) => {
      const url = String(input);
      sent.push({ method: init.method ?? 'GET', url, headers: init.headers as Record<string, string>, ...(typeof init.body === 'string' ? { body: JSON.parse(init.body) as Record<string, unknown> } : {}) });
      if (url.startsWith('https://ci.example.test/')) return new Response(JSON.stringify({ value: 'identity' }));
      if (url.endsWith('/ci/checks')) return next(start);
      if (url.includes('/ci/checks/')) return next(read);
      if (url.includes('/comments')) return new Response(init.method === 'GET' ? '[]' : '{}', { status: 200 });
      return new Response('{}', { status: 404 });
    }) as typeof fetch,
  };
  const run = (...argv: string[]) => runCheck(['--product', 'acme', '--url', 'https://acme-7.example.test', ...argv], deps);
  return { sent, said, deps, run, posts: () => sent.filter((s) => s.url.endsWith('/ci/checks')) };
}

describe('hoike-runner check: exit codes', () => {
  const ended = (conclusion?: string, state = 'finished'): { read: Answer[] } => ({ read: [[200, { state, ...(conclusion !== undefined ? { conclusion } : {}), summary: 's' }]] });

  it.each([['success', 0], ['neutral', 0], ['failure', 1], ['action_required', 1]])('a check that ends %s exits %i', async (conclusion, code) => {
    expect(await world(ended(conclusion)).run()).toBe(code);
  });

  it('a superseded or cancelled check does not fail the job', async () => {
    expect(await world(ended(undefined, 'superseded')).run()).toBe(0);
    expect(await world(ended(undefined, 'cancelled')).run()).toBe(0);
  });

  it('waits while the check waits or runs', async () => {
    const w = world({ read: [[200, { state: 'waiting', summary: '' }], 'unreachable', [200, { state: 'running', summary: '' }], [200, { state: 'finished', conclusion: 'failure', summary: 's' }]] });
    expect(await w.run()).toBe(1);
  });

  it('an outage of Hoʻike’s does not stop the merge, and says the commit was not checked', async () => {
    for (const start of [['unreachable'], [[503, { message: 'down' }]]] as Answer[][]) {
      const w = world({ start });
      expect(await w.run()).toBe(0);
      expect(w.said.join('\n')).toContain('This commit was not checked.');
      expect(w.posts()).toHaveLength(4);
    }
    const never = world({ read: [[200, { state: 'running', summary: '' }]] });
    expect(await never.run()).toBe(0);
    expect(never.said.join('\n')).toContain('did not finish in time');
  });

  it('a refusal is something to fix', async () => {
    const w = world({ start: [[404, { error: 'not_listed', message: 'No product checks this repository.' }]] });
    expect(await w.run()).toBe(2);
    expect(w.said.join('\n')).toContain('No product checks this repository.');
    expect(w.posts()).toHaveLength(1);
  });

  it('asks again for a moment about a commit Hoʻike has not heard of yet', async () => {
    const w = world({ start: [[409, { error: 'not_seen_yet' }], [200, { id: 'pck_1', state: 'running', token: 't', reportedByHost: true }]] });
    expect(await w.run()).toBe(0);
    expect(w.posts()).toHaveLength(2);
    expect(await world({ start: [[409, { error: 'not_seen_yet', message: 'not yet' }]] }).run()).toBe(2);
  });

  it.each([
    [['--nope']], [['--runner', 'there']], [['--hoike', 'http://hoike.example.test']], [['--number', 'x']],
  ])('%j exits 2 and sends nothing', async (argv) => {
    const w = world({}, actions({ GITHUB_EVENT_PATH: '' }));
    expect(await w.run(...argv)).toBe(2);
    expect(w.sent).toEqual([]);
  });

  it('with no identity and no secret it exits 2; on a fork, which is given neither, 0', async () => {
    const bare = { ACTIONS_ID_TOKEN_REQUEST_URL: '', ACTIONS_ID_TOKEN_REQUEST_TOKEN: '' };
    expect(await world({}, actions(bare)).run()).toBe(2);
    const fork = world({}, actions({ ...bare, GITHUB_EVENT_PATH: eventFile({ head: { sha: HEAD, repo: { full_name: 'someone/shop' } } }) }));
    expect(await fork.run()).toBe(0);
    expect(fork.sent).toEqual([]);
  });
});

describe('hoike-runner check: what it sends', () => {
  it('the commit, the files it changes, and the job’s identity made for this Hoʻike', async () => {
    const w = world();
    await w.run();
    expect(w.sent[0]!.url).toBe('https://ci.example.test/token?v=1&audience=https%3A%2F%2Fapp.hoike.ai');
    expect(w.posts()[0]).toMatchObject({
      url: 'https://app.hoike.ai/ci/checks', headers: { authorization: 'Bearer identity' },
      body: { product: 'acme', repository: 'acme/shop', number: 7, headSha: HEAD, baseSha: BASE, title: 'Fix the cart', author: 'mele', changedFiles: ['src/cart.ts', 'docs/a b.md'], url: 'https://acme-7.example.test' },
    });
  });

  it('signs with the CI secret where there is no identity', async () => {
    const secret = `whsec_${'0'.repeat(32)}`;
    const w = world({}, { HOIKE_CI_SECRET: secret });
    expect(await w.run('--repository', 'acme/shop', '--number', '7', '--sha', HEAD)).toBe(0);
    expect(w.posts()[0]!.headers['x-hoike-signature']).toMatch(/^sha256=[0-9a-f]{64}$/);
    expect(w.posts()[0]!.headers).not.toHaveProperty('authorization');
    expect(w.said.join('\n')).not.toContain(secret);
  });

  it('with the host reporting the result itself, hands over and ends, unless asked to wait', async () => {
    const reported: Answer[] = [[200, { id: 'pck_1', state: 'running', token: 't', reportedByHost: true }]];
    const handed = world({ start: [...reported] });
    expect(await handed.run()).toBe(0);
    expect(handed.sent.filter((s) => s.url.includes('/ci/checks/'))).toEqual([]);
    const waited = world({ start: [...reported], read: [[200, { state: 'finished', conclusion: 'failure', summary: 's' }]] });
    expect(await waited.run('--wait')).toBe(1);
    expect(waited.sent.filter((s) => s.url.includes('/comments'))).toEqual([]);
  });

  it('writes the summary, and the comment when nothing else does', async () => {
    const summary = join(folder, 'summary.md');
    const w = world({}, actions({ GITHUB_STEP_SUMMARY: summary, GITHUB_TOKEN: 'job-token' }));
    expect(await w.run()).toBe(0);
    expect(readFileSync(summary, 'utf8')).toBe('### passed\n');
    expect(w.sent.at(-1)).toMatchObject({ method: 'POST', url: 'https://api.github.com/repos/acme/shop/issues/7/comments', body: { body: '<!-- hoike-check:acme -->\n### passed' } });
  });
});

describe('the pull request’s one comment', () => {
  it('changes the one a bot wrote with this product’s mark, and no person’s', async () => {
    const calls: Array<[string, string]> = [];
    const mark = '<!-- hoike-check:acme -->';
    const fetcher = (async (url: string, init: RequestInit) => {
      calls.push([init.method!, url]);
      return new Response(JSON.stringify(init.method === 'GET' ? [{ id: 1, body: mark, user: { type: 'User' } }, { id: 2, body: `${mark}\nold`, user: { type: 'Bot' } }] : {}));
    }) as typeof fetch;
    expect(await writeComment({ env: { GITHUB_TOKEN: 't' }, fetch: fetcher, repository: 'acme/shop', number: 7, product: 'acme', body: 'new' })).toEqual({ ok: true });
    expect(calls.at(-1)).toEqual(['PATCH', 'https://api.github.com/repos/acme/shop/issues/comments/2']);
  });
});

describe('what the job knows', () => {
  it('flags win over the event file, and a commit that is no commit is left out', () => {
    expect(pullJobOf({ GITHUB_EVENT_PATH: eventFile() }, { number: '9', sha: 'main' })).toMatchObject({ number: 9, repository: 'acme/shop', baseSha: BASE });
    expect(pullJobOf({ GITHUB_EVENT_PATH: eventFile() }, { sha: 'main' })).not.toHaveProperty('headSha');
  });

  it('says nothing of the files when git can’t, as in a shallow checkout', () => {
    expect(changedFiles(() => { throw new Error('no merge base'); }, BASE, HEAD)).toBeUndefined();
    expect(changedFiles(() => MERGE, undefined, HEAD)).toBeUndefined();
    expect(changedFiles((args) => (args[0] === 'merge-base' ? MERGE : 'a\0'.repeat(3_001)), BASE, HEAD)).toBeUndefined();
  });
});
