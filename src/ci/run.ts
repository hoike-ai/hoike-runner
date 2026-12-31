import { randomUUID } from 'node:crypto';
import { flagsOf, hoikeAddress, NO_PROOF, oneLine, POLL_MS, proofOf, report, Setup, START_ATTEMPTS, Unavailable } from './caller.js';
import { harmless } from '../core/printable.js';

// `hoike-runner run`: a pipeline step asks Hoʻike for a run on an environment and, with --wait, ends with what the run said.
//
// Exit codes: 0 passed (without --wait: started); 1 a journey failed; 2 the run could not finish, Hoʻike could not be reached, or something in the
// setup needs fixing. An outage is never a pass unless the pipeline says so with --allow-unavailable, which covers the first two and warns.

const DEFAULT_MINUTES = 60;
/** The token that reads a run lasts two hours. */
const MAX_MINUTES = 120;
/** What Hoʻike takes as a version. */
const MAX_VERSION = 200;

export const RUN_USAGE = 'usage: hoike-runner run --product <key> --environment <name> [--journeys <id,id> | --tags <filter>]\n'
  + '       [--run-tags <tag,tag>] [--version <text>] [--wait] [--timeout <minutes>] [--allow-unavailable] [--hoike <address>]\n'
  + '\n  --journeys           only these journeys, by id. Without it, every active journey.\n'
  + '  --tags               only the journeys that match these tags: smoke; smoke,critical for either one; "smoke -slow" for smoke without slow.\n'
  + '                       When none matches, nothing runs and it exits 2. An empty --tags or --journeys does the same.\n'
  + '  --run-tags           tags for the run itself, to find it by later, such as deploy:abc123.\n'
  + `  --version            what is deployed there, as the run will show it: one line, at most ${String(MAX_VERSION)} characters. Without it, the version the\n`
  + '                       environment’s last deploy report named.\n'
  + '  --wait               wait for the run to end and exit with its verdict. It also waits its turn while another run is on that environment.\n'
  + `  --timeout            with --wait: how many minutes to wait, 1 to ${String(MAX_MINUTES)}. Default ${String(DEFAULT_MINUTES)}.\n`
  + '  --allow-unavailable  exit 0 with a warning when Hoʻike can’t be reached or the run can’t finish. A failed journey still exits 1.\n'
  + '\nExit codes: 0 passed (without --wait: started), 1 a journey failed, 2 could not finish, Hoʻike can’t be reached, or the setup needs fixing.\n'
  + '\nIn GitHub Actions the job needs `permissions: { id-token: write }`, and its repository listed in Settings › Connections. Other CI systems,\n'
  + 'or a repository that isn’t listed, set HOIKE_CI_SECRET to the product’s CI signing secret.\n';

export interface PipelineDeps {
  env: NodeJS.ProcessEnv;
  say: (line: string) => void;
  /** Seams for tests. */
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

interface Started { id: string; token: string; message: string; url?: string }
interface Answer { state: string; verdict?: string; summary?: string }

/** Refusals that pass by themselves: another run is on the environment, or the queue is full. */
const BUSY = new Set(['run_in_progress', 'queue_full']);
const ALLOW = 'allow-unavailable';

export async function runPipeline(argv: string[], given: PipelineDeps): Promise<number> {
  // Everything it prints goes through here.
  const say = (line: string): void => given.say(harmless(line));
  const deps = { ...given, say };
  if (argv.includes('--help') || argv.includes('-h')) { say(RUN_USAGE); return 0; }
  try {
    return await run(argv, deps);
  } catch (err) {
    // Whatever else went wrong is no verdict either: 1 says a journey failed, and only that.
    if (!(err instanceof Unavailable)) { say(err instanceof Error ? err.message : String(err)); return 2; }
    if (!argv.includes(`--${ALLOW}`)) { say(err.message); return 2; }
    say(`Warning: ${err.message} This step passes because of --${ALLOW}: nothing says the app works.`);
    return 0;
  }
}

async function run(argv: string[], deps: PipelineDeps): Promise<number> {
  const { env, say } = deps;
  const fetcher = deps.fetch ?? fetch;
  const now = deps.now ?? Date.now;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));

  const flags = flagsOf(argv, { valued: ['product', 'environment', 'journeys', 'tags', 'run-tags', 'version', 'timeout', 'hoike'], switches: ['wait', ALLOW], filters: ['journeys', 'tags'] });
  if (typeof flags === 'string') throw new Setup(`${flags}\n${RUN_USAGE}`);
  const { product, environment } = flags.values;
  const wait = flags.on.has('wait');
  if (product === undefined || environment === undefined) throw new Setup(`Name the product with --product and the environment with --environment.\n${RUN_USAGE}`);
  if (flags.values['timeout'] !== undefined && !wait) throw new Setup('--timeout says how long to wait: use it with --wait.');
  const minutes = Number(flags.values['timeout'] ?? DEFAULT_MINUTES);
  if (!Number.isInteger(minutes) || minutes < 1 || minutes > MAX_MINUTES) throw new Setup(`--timeout is a whole number of minutes, 1 to ${String(MAX_MINUTES)}.`);
  const listed = (flag: string): string[] | undefined => flags.values[flag]?.split(',').map((v) => v.trim()).filter((v) => v !== '');
  const journeys = listed('journeys');
  if (journeys?.length === 0) throw new Setup('--journeys is empty, so nothing ran. Name a journey, or leave out --journeys to run them all.');
  // Hoʻike judges the tags: it says what is wrong with one.
  const tags = flags.values['tags']?.trim();
  if (tags === '') throw new Setup('--tags is empty, so nothing ran. Name a tag, or leave out --tags to run every journey.');
  if (tags !== undefined && journeys !== undefined) throw new Setup('Use --journeys or --tags, not both.');
  const runTags = listed('run-tags');
  if (runTags?.length === 0) throw new Setup('--run-tags names no tag. Leave it out for a run without tags.');
  const version = flags.values['version']?.trim();
  if (version !== undefined && (version === '' || version.length > MAX_VERSION || /[\r\n]/.test(version))) throw new Setup(`--version is one line of text, 1 to ${String(MAX_VERSION)} characters.`);
  const hoike = hoikeAddress(flags.values['hoike'], env);
  const proof = proofOf(env, { hoike, fetch: fetcher, now });
  if (proof === undefined) throw new Setup(NO_PROOF);

  const until = now() + minutes * 60_000;
  const waited = `within ${String(minutes)} ${minutes === 1 ? 'minute' : 'minutes'}`;
  // One id for every attempt: when an answer is lost on the way, the next attempt is answered with the run the first one started.
  const body = JSON.stringify({ product, environment, ...(journeys !== undefined ? { journeys } : {}), ...(tags !== undefined ? { tags } : {}), ...(runTags !== undefined ? { runTags } : {}), ...(version !== undefined ? { version } : {}), requestId: randomUUID() });
  const started = await start();
  say(oneLine(`${started.message}${started.url !== undefined ? ` ${started.url}` : ''}`));
  if (!wait) return 0;

  const ended = await end(started);
  if (ended.summary !== undefined) report(ended.summary, env, say);
  if (ended.verdict === 'passed') return 0;
  if (ended.verdict === 'failed') return 1;
  throw new Unavailable('The run could not finish, so it has no verdict on the app.');

  async function start(): Promise<Started> {
    let toldBusy = false;
    for (let failures = 0; ;) {
      let status = 0;
      let json: (Partial<Started> & { error?: string }) | undefined;
      const headers = await proof!.headers(body);
      try {
        const res = await fetcher(`${hoike}/ci/runs`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body, redirect: 'error', signal: AbortSignal.timeout(60_000) });
        status = res.status;
        json = (await res.json()) as typeof json;
      } catch { /* no answer: tried again */ }
      if (status === 200 && json?.id !== undefined && json.token !== undefined) return json as Started;
      const why = oneLine(json?.message ?? json?.error ?? `status ${String(status)}`);
      if (status === 409 && json?.error !== undefined && BUSY.has(json.error)) {
        if (!wait) throw new Unavailable(`No run was started: ${why} Use --wait to wait for its turn.`);
        if (now() >= until) throw new Unavailable(`No run could start ${waited}: ${why}`);
        if (!toldBusy) say(`Waiting to start: ${why}`);
        toldBusy = true;
        await sleep(POLL_MS);
        continue;
      }
      if (status >= 400 && status < 500 && status !== 429) throw new Setup(`Hoʻike refused this run: ${why}`);
      if (++failures >= START_ATTEMPTS) throw new Unavailable(status === 0 ? `Hoʻike could not be reached at ${hoike}.` : `Hoʻike could not start a run: ${why}`);
      await sleep(POLL_MS * failures);
    }
  }

  async function end(of: Started): Promise<Answer> {
    while (now() < until) {
      try {
        const res = await fetcher(`${hoike}/ci/runs/${encodeURIComponent(of.id)}`, { headers: { authorization: `Bearer ${of.token}` }, redirect: 'error', signal: AbortSignal.timeout(30_000) });
        if (res.status === 200) {
          const got = (await res.json()) as Answer;
          if (got.state !== 'running') return got;
        } else if (res.status === 401 || res.status === 404) throw new Unavailable('Hoʻike no longer answers about this run.');
      } catch (err) {
        if (err instanceof Unavailable) throw err;
        // Asked again.
      }
      await sleep(POLL_MS);
    }
    throw new Unavailable(`The run did not finish ${waited}. It goes on in Hoʻike.`);
  }
}
