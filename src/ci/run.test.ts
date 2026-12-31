import { createHmac } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { runPipeline, type PipelineDeps } from './run.js';

const SECRET = `whsec_${'0'.repeat(32)}`;
const folder = mkdtempSync(join(tmpdir(), 'pipeline-run-'));
afterAll(() => rmSync(folder, { recursive: true, force: true }));

interface Sent { method: string; url: string; headers: Record<string, string>; raw?: string }
type Answer = [number, unknown] | 'unreachable';

const STARTED: Answer = [200, { id: 'run_1', token: 'read-token', message: 'Started Run 4 on Staging: 2 of 2 journeys queued.', url: 'https://app.hoike.ai/environments/runs/run_1' }];
const ended = (verdict: string): Answer => [200, { id: 'run_1', state: 'finished', verdict, summary: `### ${verdict}` }];
const RUNNING: Answer = [200, { id: 'run_1', state: 'running' }];
const BUSY: Answer = [409, { error: 'run_in_progress', message: 'Run 3 on Staging is running.' }];

/** A Hoʻike that answers in turn: each list's last answer repeats. The clock moves only while the command sleeps. */
function world(answers: { start?: Answer[]; read?: Answer[] } = {}, env: NodeJS.ProcessEnv = { HOIKE_CI_SECRET: SECRET }) {
  const sent: Sent[] = [];
  const said: string[] = [];
  const start = answers.start ?? [STARTED];
  const read = answers.read ?? [ended('passed')];
  const next = (list: Answer[]): Response => {
    const answer = list.length > 1 ? list.shift()! : list[0]!;
    if (answer === 'unreachable') throw new TypeError('fetch failed');
    return new Response(JSON.stringify(answer[1]), { status: answer[0] });
  };
  let at = Date.parse('2026-06-01T12:00:00Z');
  const deps: PipelineDeps = {
    env, say: (l) => said.push(l), now: () => at, sleep: async (ms) => { at += ms; },
    fetch: (async (input: string | URL, init: RequestInit = {}) => {
      const url = String(input);
      sent.push({ method: init.method ?? 'GET', url, headers: (init.headers ?? {}) as Record<string, string>, ...(typeof init.body === 'string' ? { raw: init.body } : {}) });
      if (url.startsWith('https://ci.example.test/')) return new Response(JSON.stringify({ value: 'identity' }));
      return url.endsWith('/ci/runs') ? next(start) : next(read);
    }) as typeof fetch,
  };
  const run = (...argv: string[]) => runPipeline(['--product', 'acme', '--environment', 'Staging', ...argv], deps);
  return { sent, said, run, text: () => said.join('\n'), posts: () => sent.filter((s) => s.method === 'POST') };
}

describe('hoike-runner run: exit codes', () => {
  it.each([['passed', 0], ['failed', 1], ['could_not_finish', 2]])('a run that ends %s exits %i', async (verdict, code) => {
    const w = world({ read: [RUNNING, 'unreachable', ended(verdict)] });
    expect(await w.run('--wait')).toBe(code);
    expect(w.text()).toContain(`### ${verdict}`);
  });

  it('a verdict it does not know is never a pass', async () => {
    expect(await world({ read: [ended('something_new')] }).run('--wait')).toBe(2);
    expect(await world({ read: [[200, { id: 'run_1', state: 'finished' }]] }).run('--wait')).toBe(2);
  });

  it.each<[string, Answer]>([['unreachable', 'unreachable'], ['down', [503, { message: 'down' }]], ['rate limited', [429, {}]]])('Hoʻike %s exits 2, after asking four times', async (_name, answer) => {
    const w = world({ start: [answer] });
    expect(await w.run('--wait')).toBe(2);
    expect(w.posts()).toHaveLength(4);
  });

  it('a run that does not end in time exits 2, after as long as --timeout says', async () => {
    const w = world({ read: [RUNNING] });
    expect(await w.run('--wait', '--timeout', '1')).toBe(2);
    expect(w.text()).toContain('did not finish within 1 minute');
    expect(w.sent.length).toBeLessThan(20);
  });

  it('--allow-unavailable turns an outage and an unfinished run into 0, with a warning', async () => {
    for (const w of [world({ start: ['unreachable'] }), world({ read: [ended('could_not_finish')] }), world({ read: [[404, {}]] })]) {
      expect(await w.run('--wait', '--allow-unavailable')).toBe(0);
      expect(w.text()).toMatch(/Warning: .*--allow-unavailable/);
    }
  });

  it('--allow-unavailable hides neither a failure nor a mistake in the setup', async () => {
    expect(await world({ read: [ended('failed')] }).run('--wait', '--allow-unavailable')).toBe(1);
    expect(await world({ start: [[401, { error: 'unauthorized', message: 'no' }]] }).run('--allow-unavailable')).toBe(2);
    expect(await world().run('--nope', '--allow-unavailable')).toBe(2);
  });

  it('a refusal is something to fix: it is said, and not asked again', async () => {
    const w = world({ start: [[404, { error: 'not_found', message: 'No environment Staging.' }]] });
    expect(await w.run()).toBe(2);
    expect(w.text()).toContain('No environment Staging.');
    expect(w.posts()).toHaveLength(1);
  });

  it('without --wait it starts the run and ends', async () => {
    const w = world();
    expect(await w.run()).toBe(0);
    expect(w.sent).toHaveLength(1);
    expect(w.text()).toContain('https://app.hoike.ai/environments/runs/run_1');
  });

  it('while another run holds the environment, --wait waits its turn; without it, exits 2', async () => {
    const waits = world({ start: [BUSY, BUSY, STARTED] });
    expect(await waits.run('--wait')).toBe(0);
    expect(waits.posts()).toHaveLength(3);
    expect(waits.said.filter((l) => l.includes('Run 3 on Staging is running.'))).toHaveLength(1);
    const now = world({ start: [BUSY] });
    expect(await now.run()).toBe(2);
    expect(now.posts()).toHaveLength(1);
    expect(await world({ start: [BUSY] }).run('--wait', '--timeout', '1')).toBe(2);
  });

  it.each([
    [['--nope']], [['--timeout', '0', '--wait']], [['--timeout', '121', '--wait']], [['--timeout', 'x', '--wait']], [['--timeout', '5']],
    [['--hoike', 'http://hoike.example.test']], [['--journeys', ',']], [['--product']],
    [['--tags', ' ']], [['--tags', '']], [['--tags=']], [['--journeys', '']], [['--journeys=']], [['--tags', 'smoke', '--tags', '']], [['--run-tags', ',']], [['--tags', 'smoke', '--journeys', 'checkout']],
    [['--version', 'x'.repeat(201)]], [['--version', 'two\nlines']], [['--version', ' ']],
  ])('%j exits 2 and sends nothing', async (argv) => {
    const w = world();
    expect(await w.run(...argv)).toBe(2);
    expect(w.sent).toEqual([]);
  });

  it('--version goes with the request, trimmed; without it, or left empty by the pipeline, none does; too long a one is refused in words', async () => {
    const versionOf = async (...argv: string[]): Promise<unknown> => {
      const w = world();
      expect(await w.run(...argv)).toBe(0);
      return (JSON.parse(w.posts()[0]!.raw!) as { version?: string }).version;
    };
    expect(await versionOf('--version', ' 2.4.1 ')).toBe('2.4.1');
    expect(await versionOf(`--version=${'x'.repeat(200)}`)).toBe('x'.repeat(200));
    expect(await versionOf()).toBeUndefined();
    expect(await versionOf('--version', '')).toBeUndefined();
    const w = world();
    expect(await w.run('--version', 'x'.repeat(201))).toBe(2);
    expect(w.text()).toBe('--version is one line of text, 1 to 200 characters.');
  });

  it('--tags goes as it was typed and --run-tags as a list; the run’s verdict is the exit code', async () => {
    for (const [verdict, code] of [['passed', 0], ['failed', 1], ['could_not_finish', 2]] as const) {
      const w = world({ read: [ended(verdict)] });
      expect(await w.run('--wait', '--tags', '-slow smoke,critical', '--run-tags', 'deploy:abc123, nightly')).toBe(code);
      expect(JSON.parse(w.posts()[0]!.raw!)).toEqual({ product: 'acme', environment: 'Staging', tags: '-slow smoke,critical', runTags: ['deploy:abc123', 'nightly'], requestId: expect.any(String) });
    }
  });

  it('tags that match no journey exit 2, said once and never excused', async () => {
    const none: Answer = [409, { error: 'no_tagged_journeys', message: 'No Ready journey matches the tags smoke, so nothing ran.' }];
    for (const argv of [['--tags', 'smoke'], ['--tags', 'smoke', '--wait', '--allow-unavailable']]) {
      const w = world({ start: [none] });
      expect(await w.run(...argv)).toBe(2);
      expect(w.posts()).toHaveLength(1);
      expect(w.text()).toContain('No Ready journey matches the tags smoke');
    }
  });

  it('an empty --tags or --journeys, as an unset variable gives, says what to do instead', async () => {
    for (const [flag, words] of [['--tags', '--tags is empty, so nothing ran. Name a tag, or leave out --tags to run every journey.'], ['--journeys', '--journeys is empty, so nothing ran. Name a journey, or leave out --journeys to run them all.']] as const) {
      const w = world();
      expect(await w.run(flag, '', '--allow-unavailable')).toBe(2);
      expect(w.text()).toBe(words);
    }
  });

  it('an error nobody expected is not a failed journey', async () => {
    const w = world({}, { HOIKE_CI_SECRET: SECRET, GITHUB_STEP_SUMMARY: join(folder, 'missing', 'summary.md') });
    expect(await w.run('--wait')).toBe(2);
  });

  it('needs a product, an environment and something to prove itself with', async () => {
    const w = world({}, {});
    expect(await w.run()).toBe(2);
    expect(w.text()).toContain('HOIKE_CI_SECRET');
    expect(await runPipeline(['--product', 'acme'], { env: { HOIKE_CI_SECRET: SECRET }, say: () => undefined })).toBe(2);
    expect(await runPipeline(['--help'], { env: {}, say: () => undefined })).toBe(0);
  });
});

describe('hoike-runner run: what it sends', () => {
  it('signs the request with the CI secret, afresh each time, and never says the secret', async () => {
    const w = world({ start: ['unreachable', STARTED] });
    expect(await w.run('--journeys', 'checkout, sign-in')).toBe(0);
    const [first, second] = w.posts();
    expect(JSON.parse(second!.raw!)).toEqual({ product: 'acme', environment: 'Staging', journeys: ['checkout', 'sign-in'], requestId: expect.stringMatching(/^[0-9a-f-]{36}$/) });
    // Every attempt says that it is the same request; another command's is another.
    expect(first!.raw).toBe(second!.raw);
    const other = world();
    await other.run('--journeys', 'checkout, sign-in');
    expect(other.posts()[0]!.raw).not.toBe(first!.raw);
    const h = second!.headers;
    const mac = createHmac('sha256', SECRET).update(`${h['x-hoike-timestamp']!}.${h['x-hoike-delivery']!}.${second!.raw!}`).digest('hex');
    expect(h['x-hoike-signature']).toBe(`sha256=${mac}`);
    expect(first!.headers['x-hoike-delivery']).not.toBe(h['x-hoike-delivery']);
    expect(w.text()).not.toContain(SECRET);
  });

  it('in GitHub Actions uses the job’s identity, made for this Hoʻike, and writes the job summary', async () => {
    const summary = join(folder, 'summary.md');
    const w = world({}, { ACTIONS_ID_TOKEN_REQUEST_URL: 'https://ci.example.test/token?v=1', ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'request', GITHUB_STEP_SUMMARY: summary });
    expect(await w.run('--wait')).toBe(0);
    expect(w.sent[0]!.url).toBe('https://ci.example.test/token?v=1&audience=https%3A%2F%2Fapp.hoike.ai');
    expect(w.posts()[0]!.headers).toMatchObject({ authorization: 'Bearer identity' });
    expect(w.sent.at(-1)).toMatchObject({ url: 'https://app.hoike.ai/ci/runs/run_1', headers: { authorization: 'Bearer read-token' } });
    expect(readFileSync(summary, 'utf8')).toBe('### passed\n');
    expect(w.text()).not.toMatch(/read-token|identity/);
  });
});

describe('hoike-runner run: names other people wrote', () => {
  /** A name that tries each way to give the CI system an order, or to redraw the log. */
  const NAME = 'Refund\n::error title=x::from a name\r\n  ::add-mask::y\u2028::warning::z\u0085::notice::n ##vso[task.setvariable variable=a]b ##[error]c ##teamcity[d]\u001b[2Je\u0000\u009b1m \u202eevil\u202c \u2066f\u2069\u200e\u200f\u061c';
  const turns = (said: readonly string[]): boolean => /[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/.test(said.join(''));
  // GitHub takes `::` at the start of a line, spaces before it or not; the `##…[` of GitHub, Azure and TeamCity counts anywhere in one.
  const orders = (said: readonly string[]): string[] => said.flatMap((l) => l.split(/[\n\r\u0085\u2028\u2029]/)).filter((l) => /^\s*::|##[a-z]*\[/i.test(l));
  const controls = (said: readonly string[]): boolean => /[^\P{Cc}\n]/u.test(said.join(''));

  it.each<[string, { start?: Answer[]; read?: Answer[] }, number]>([
    ['the start message', { start: [[200, { id: 'run_1', token: 't', message: `Started Run 4 on ${NAME}. Left out: ${NAME}, still Drafting.`, url: `https://app.hoike.ai/${NAME}` }]] }, 0],
    ['a refusal', { start: [[409, { error: 'no_tagged_journeys', message: NAME }]] }, 2],
    ['a refusal by its code alone', { start: [[400, { error: NAME }]] }, 2],
    ['the wait for another run', { start: [[409, { error: 'run_in_progress', message: `Run 3 on ${NAME} is running.` }], STARTED] }, 0],
    ['an outage', { start: [[503, { message: NAME }]] }, 2],
  ])('%s is one line that starts with our own words, and gives no order', async (_name, answers, code) => {
    const w = world(answers);
    expect(await w.run('--wait')).toBe(code);
    expect(w.text()).toContain('Refund');
    expect(w.said.filter((l) => l.includes('Refund') && l.includes('\n'))).toEqual([]);
    expect(w.said.filter((l) => /^\s*(Refund|from a name)/.test(l))).toEqual([]);
    expect(orders(w.said)).toEqual([]);
    expect(controls(w.said)).toBe(false);
    expect(turns(w.said)).toBe(false);
  });

  it('the summary keeps its lines, and none of them gives an order', async () => {
    const w = world({ read: [[200, { id: 'run_1', state: 'finished', verdict: 'passed', summary: `### Hoʻike\n\n| a |\n${NAME}` }]] });
    expect(await w.run('--wait')).toBe(0);
    expect(w.said.at(-1)).toMatch(/^### Hoʻike\n\n\| a \|\nRefund\n/);
    expect(orders(w.said)).toEqual([]);
    expect(controls(w.said)).toBe(false);
  });

  it('the summary on the job’s page is filtered as the log is', async () => {
    const file = join(folder, 'hostile-summary.md');
    const w = world({ read: [[200, { id: 'run_1', state: 'finished', verdict: 'passed', summary: NAME }]] }, { HOIKE_CI_SECRET: SECRET, GITHUB_STEP_SUMMARY: file });
    expect(await w.run('--wait')).toBe(0);
    const written = [readFileSync(file, 'utf8')];
    expect(orders(written)).toEqual([]);
    expect(controls(written)).toBe(false);
    expect(turns(written)).toBe(false);
  });

  it('a flag it does not know is repeated on one line', async () => {
    const w = world();
    expect(await w.run(`--nope\n${NAME}`)).toBe(2);
    expect(orders(w.said)).toEqual([]);
    expect(controls(w.said)).toBe(false);
  });
});
