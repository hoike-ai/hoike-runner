import { createHmac, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import type { JobExecutor } from '../serve/serve.js';
import { writeComment } from './comment.js';
import { changedFiles, pullJobOf, type Git, type PullJob } from './job.js';
import { serveHere } from './serve-here.js';

// `hoike-runner check`: check this pull request from its CI job. It tells Hoʻike the commit and where its preview answers, optionally runs the
// journeys in the job, and ends with what the check said.
//
// Exit codes: 0 passed, or Hoʻike could not finish (an outage of ours does not stop your merge); 1 confirmed failures, or the product holds the
// merge when Hoʻike can't finish; 2 something in the setup to fix.

export const CHECK_USAGE = 'usage: hoike-runner check --product <key> [--url <address>] [--runner here] [--wait] [--app-key <key>] [--hoike <address>]\n'
  + '       [--repository <owner/name>] [--number <pull request>] [--sha <commit>] [--base <commit>]\n'
  + '\n  --url          where the preview, or the app this job started, answers. Without it Hoʻike waits for the deployment to report it.\n'
  + '  --runner here  run the journeys in this job, for an app with no public address. Test passwords are read from HOIKE_SECRET_<NAME>.\n'
  + '  --wait         wait for the result even when Hoʻike reports it on the pull request itself.\n'
  + '\nIn GitHub Actions the job needs `permissions: { id-token: write, pull-requests: write, contents: read }`. Other CI systems set HOIKE_CI_SECRET\n'
  + 'to the product’s CI signing secret, and give --repository, --number and --sha.\n';

const DEFAULT_HOIKE = 'https://app.hoike.ai';
const POLL_MS = 5_000;
/** Half an hour for a preview, half an hour to run, and a little more. */
const WAIT_MS = 65 * 60_000;
const START_ATTEMPTS = 4;
/** How long a commit Hoʻike has not heard of yet is asked about again. */
const NOT_SEEN_MS = 2 * 60_000;

export interface CheckDeps {
  env: NodeJS.ProcessEnv;
  version: string;
  say: (line: string) => void;
  signal?: AbortSignal;
  /** Seams for tests. */
  fetch?: typeof fetch;
  git?: Git;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  execute?: JobExecutor;
}

interface Flags { product?: string; url?: string; runner?: string; wait?: boolean; 'app-key'?: string; hoike?: string; repository?: string; number?: string; sha?: string; base?: string }
const VALUED = new Set(['product', 'url', 'runner', 'app-key', 'hoike', 'repository', 'number', 'sha', 'base']);

function flagsOf(argv: string[]): Flags | string {
  const out: Record<string, string | boolean> = {};
  for (let i = 0; i < argv.length; i++) {
    const [, name, joined] = /^--([a-z-]+)(?:=(.*))?$/.exec(argv[i]!) ?? [];
    if (name === 'wait' && joined === undefined) { out[name] = true; continue; }
    if (name === undefined || !VALUED.has(name)) return `I don’t know the option ${argv[i]!}.`;
    const value = joined ?? argv[++i];
    if (value === undefined) return `--${name} needs a value.`;
    // A CI step passes an empty value for an input it left out.
    if (value !== '') out[name] = value;
  }
  return out as Flags;
}

class Setup extends Error {}
class Unavailable extends Error {}

const LOOPBACK = /^(localhost|127(\.\d{1,3}){3}|\[::1\])$/;

function addressOf(typed: string): string {
  let url: URL;
  try { url = new URL(typed); } catch { throw new Setup(`${typed} is not an address.`); }
  // The job's identity goes to this address: over plain http only to this computer.
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && LOOPBACK.test(url.hostname))) throw new Setup('The Hoʻike address must start with https://.');
  return url.origin;
}

export async function runCheck(argv: string[], deps: CheckDeps): Promise<number> {
  const { env, say } = deps;
  if (argv.includes('--help') || argv.includes('-h')) { say(CHECK_USAGE); return 0; }
  try {
    return await check(argv, deps);
  } catch (err) {
    if (err instanceof Setup) { say(err.message); return 2; }
    if (err instanceof Unavailable) { say(`${err.message} This commit was not checked.`); return 0; }
    throw err;
  }
}

async function check(argv: string[], deps: CheckDeps): Promise<number> {
  const { env, say } = deps;
  const fetcher = deps.fetch ?? fetch;
  const now = deps.now ?? Date.now;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const signal = deps.signal ?? new AbortController().signal;

  const flags = flagsOf(argv);
  if (typeof flags === 'string') throw new Setup(`${flags}\n${CHECK_USAGE}`);
  if (flags.product === undefined) throw new Setup(`Name the product with --product.\n${CHECK_USAGE}`);
  if (flags.runner !== undefined && flags.runner !== 'here' && flags.runner !== 'default') throw new Setup('--runner is `here`, or left out.');
  const here = flags.runner === 'here';
  if (here && flags.url === undefined) throw new Setup('--runner here needs --url: the address the app answers at in this job.');
  const hoike = addressOf(flags.hoike ?? (env['HOIKE_URL']?.trim() || DEFAULT_HOIKE));

  const job = pullJobOf(env, flags);
  const secret = env['HOIKE_CI_SECRET']?.trim() || undefined;
  const identityUrl = env['ACTIONS_ID_TOKEN_REQUEST_URL'];
  const identityToken = env['ACTIONS_ID_TOKEN_REQUEST_TOKEN'];
  const hasIdentity = identityUrl !== undefined && identityUrl !== '' && identityToken !== undefined && identityToken !== '';
  if (!hasIdentity && secret === undefined) {
    if (job.fork === true) { say('This pull request is from a fork, which is given no identity, so it is not checked here. A member can run it in Hoʻike.'); return 0; }
    throw new Setup('This job can’t prove itself to Hoʻike. In GitHub Actions add `permissions: id-token: write`; elsewhere set HOIKE_CI_SECRET.');
  }
  if (job.number === undefined || job.headSha === undefined) throw new Setup('I can’t tell which pull request and commit this is. Run on a pull_request event, or give --number and --sha.');
  if (!hasIdentity && job.repository === undefined) throw new Setup('Give --repository <owner/name>.');

  const git: Git = deps.git ?? ((args) => execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 16 * 1024 * 1024 }));
  const files = changedFiles(git, job.baseSha, job.headSha);
  if (files === undefined) say('I can’t tell which files this commit changes, so every journey is affected. Check out with `fetch-depth: 0` to narrow it.');

  const body = JSON.stringify(bodyOf(flags.product, job, files, { url: flags.url, appKey: flags['app-key'], here }));
  const started = await start();
  const page = started.url !== undefined ? ` ${started.url}` : '';
  say(`Hoʻike is checking this commit.${page}`);

  if (!here && flags.wait !== true && started.reportedByHost) { say('The result will be on the pull request.'); return 0; }
  if (!here && flags.url === undefined && !started.reportedByHost) throw new Setup('Give --url: with no GitHub App connected, nothing else tells Hoʻike where the preview is.');

  const over = new AbortController();
  let runnerFailed: unknown;
  const running = started.runnerKey === undefined ? Promise.resolve()
    : serveHere({ hoike, key: started.runnerKey, env, version: deps.version, drain: over.signal, signal, log: say, execute: deps.execute })
      .catch((err: unknown) => { runnerFailed = err; });
  let result: Result | undefined;
  try {
    result = await wait(started);
  } finally {
    over.abort();
    await running;
    if (started.runnerKey !== undefined) await giveBack(started.runnerKey);
  }
  if (result === undefined) {
    if (runnerFailed !== undefined) say(`The runner in this job stopped: ${runnerFailed instanceof Error ? runnerFailed.message : 'it failed'}`);
    throw new Unavailable('The check did not finish in time.');
  }

  const summaryFile = env['GITHUB_STEP_SUMMARY'];
  if (summaryFile !== undefined && summaryFile !== '') appendFileSync(summaryFile, `${result.summary}\n`);
  say(result.summary);
  if (!started.reportedByHost && result.state === 'finished' && job.repository !== undefined && env['GITHUB_ACTIONS'] === 'true') {
    const written = await writeComment({ env, fetch: fetcher, repository: job.repository, number: job.number, product: flags.product, body: result.summary });
    if (!written.ok) say(`The comment was not written: ${written.why}.`);
  }
  if (result.state === 'superseded') say('A newer commit of this pull request is checked instead.');
  return result.conclusion === 'failure' || result.conclusion === 'action_required' ? 1 : 0;

  /** The request, proved afresh each time: a signed one is taken once. */
  async function headers(): Promise<Record<string, string>> {
    if (hasIdentity) {
      const url = new URL(identityUrl!);
      url.searchParams.set('audience', hoike);
      const res = await fetcher(url, { headers: { authorization: `Bearer ${identityToken!}` }, signal: AbortSignal.timeout(15_000) }).catch(() => undefined);
      const value = res?.ok === true ? ((await res.json()) as { value?: string }).value : undefined;
      if (value === undefined) throw new Unavailable('The CI system did not give this job its identity.');
      return { authorization: `Bearer ${value}` };
    }
    const sentAt = String(Math.floor(now() / 1000));
    const delivery = randomUUID();
    const mac = createHmac('sha256', secret!).update(`${sentAt}.${delivery}.`).update(body).digest('hex');
    return { 'x-hoike-timestamp': sentAt, 'x-hoike-delivery': delivery, 'x-hoike-signature': `sha256=${mac}` };
  }

  async function start(): Promise<Started> {
    const notSeenUntil = now() + NOT_SEEN_MS;
    for (let failures = 0; ;) {
      let status = 0;
      let json: (Partial<Started> & { error?: string; message?: string }) | undefined;
      const proof = await headers();
      try {
        const res = await fetcher(`${hoike}/ci/checks`, { method: 'POST', headers: { 'content-type': 'application/json', ...proof }, body, redirect: 'error', signal: AbortSignal.timeout(60_000) });
        status = res.status;
        json = (await res.json()) as typeof json;
      } catch { /* no answer: tried again */ }
      if (status === 200 && json?.id !== undefined && json.token !== undefined) return json as Started;
      if (status === 409 && json?.error === 'not_seen_yet' && now() < notSeenUntil) { await sleep(POLL_MS); continue; }
      if (status >= 400 && status < 500 && status !== 429) throw new Setup(`Hoʻike refused this check: ${json?.message ?? json?.error ?? `status ${String(status)}`}`);
      if (++failures >= START_ATTEMPTS) throw new Unavailable(`Hoʻike could not start a check${json?.message !== undefined ? `: ${json.message}` : ` at ${hoike}.`}`);
      await sleep(POLL_MS * failures);
    }
  }

  /** Undefined: it is still not over after the longest a check takes. */
  async function wait(of: Started): Promise<Result | undefined> {
    const until = now() + WAIT_MS;
    while (now() < until && !signal.aborted) {
      try {
        const res = await fetcher(`${hoike}/ci/checks/${encodeURIComponent(of.id)}`, { headers: { authorization: `Bearer ${of.token}` }, redirect: 'error', signal: AbortSignal.timeout(30_000) });
        if (res.status === 200) {
          const got = (await res.json()) as Result;
          if (got.state !== 'waiting' && got.state !== 'running') return got;
        } else if (res.status === 401 || res.status === 404) return undefined;
      } catch { /* asked again */ }
      await sleep(POLL_MS);
    }
    return undefined;
  }

  /** The job's key has no more use: it is revoked now rather than left to run out. */
  async function giveBack(key: string): Promise<void> {
    await fetcher(`${hoike}/device/revoke`, { method: 'POST', headers: { authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(10_000) }).catch(() => undefined);
  }
}

interface Started { id: string; token: string; reportedByHost: boolean; url?: string; runnerKey?: string }
interface Result { state: string; conclusion?: string; summary: string }

function bodyOf(product: string, job: PullJob, files: string[] | undefined, how: { url?: string | undefined; appKey?: string | undefined; here: boolean }): Record<string, unknown> {
  return {
    product, headSha: job.headSha,
    ...(job.repository !== undefined ? { repository: job.repository } : {}),
    ...(job.number !== undefined ? { number: job.number } : {}),
    ...(job.baseSha !== undefined ? { baseSha: job.baseSha } : {}),
    ...(job.title !== undefined ? { title: job.title } : {}),
    ...(job.author !== undefined ? { author: job.author } : {}),
    ...(job.draft === true ? { draft: true } : {}),
    ...(files !== undefined ? { changedFiles: files } : {}),
    ...(how.url !== undefined ? { url: how.url } : {}),
    ...(how.appKey !== undefined ? { appKey: how.appKey } : {}),
    ...(how.here ? { runner: 'here' } : {}),
  };
}
