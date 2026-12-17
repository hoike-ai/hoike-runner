import { createHash } from 'node:crypto';
import { rmSync } from 'node:fs';
import { KeyRefused, RunnerClient } from '../serve/client.js';
import { mcpAddLine, type ClaudeCode } from './claude.js';
import { deviceSignIn, plain, SetupProblem, type DeviceDeps } from './device.js';
import { allProducts, configDirOf, placeOf, readKeyFile, readProduct, writeKeyFile, writeProduct, type Place, type ProductRecord } from './files.js';
import type { Runners } from './process.js';

// hoike-runner setup [--hoike <address>] [--product <key>] [--no-launch]
//   1. signs this computer in, in the browser (a code, no secret pasted);
//   2. for an app on this computer or network: keeps the runner key in the user's config folder, readable by them only, and never prints it;
//   3. registers the runner as a per-user service, so it comes back after a restart, and starts it (`hoike-runner stop`, `hoike-runner status`);
//   4. adds Hoʻike's MCP server to Claude Code for this folder, with no token;
//   5. starts Claude Code here with the first prompt (not with --no-launch).
// Running it again is safe: what is already done is kept.

export const DEFAULT_HOIKE = 'https://app.hoike.ai';
export const RESTART_LINE = 'Restart Claude Code in this folder, then say: continue Hoʻike setup.';

/**
 * What Claude Code is first asked. Plain, and about this folder: the agent reads the code and the person picks. It names the product by its key,
 * never by its name: any Admin of the product sets the name, and words of theirs must not become instructions in this person's project (S1 N2).
 */
export const firstPrompt = (productKey: string): string =>
  `Set up Hoʻike testing for this project${/^[A-Za-z0-9][A-Za-z0-9_-]{0,99}$/.test(productKey) ? ` (Hoʻike product key: ${productKey})` : ''}, using the hoike MCP server. Read the code, propose up to four journeys through the app in plain words, and let me pick one or two.`;

export interface SetupDeps {
  argv: readonly string[];
  env: NodeJS.ProcessEnv;
  cwd: string;
  home: string;
  hostname: string;
  say: (line: string) => void;
  fetch: typeof fetch;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
  openBrowser: (url: string) => void;
  runners: Runners;
  claude: ClaudeCode;
  /** Whether Hoʻike still takes a stored key. A seam for tests; by default it asks Hoʻike. */
  keyWorks?: (hoike: URL, key: string) => Promise<boolean | undefined>;
}

interface SetupOptions { hoike: URL; product?: string; launch: boolean }

const USAGE = 'Usage: hoike-runner setup [--hoike <Hoʻike address>] [--product <product key>] [--no-launch]';
const LOOPBACK = /^(localhost|.*\.localhost|127(\.\d{1,3}){3}|\[::1\])$/;

export function readSetupOptions(argv: readonly string[], env: NodeJS.ProcessEnv): SetupOptions {
  let hoike = env['HOIKE_URL']?.trim() || DEFAULT_HOIKE;
  let product: string | undefined;
  let launch = true;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '--no-launch') { launch = false; continue; }
    const m = /^--(hoike|product)(?:=([\s\S]*))?$/.exec(arg);
    if (m === null) throw new SetupProblem(`setup takes --hoike, --product and --no-launch, and argument ${String(i + 1)} is none of them. ${USAGE}`);
    const value = (m[2] ?? argv[++i])?.trim();
    if (value === undefined || value === '') throw new SetupProblem(`--${m[1]!} needs a value after it. ${USAGE}`);
    if (m[1] === 'hoike') hoike = value;
    else product = value;
  }
  let url: URL;
  try { url = new URL(hoike); } catch { throw new SetupProblem('--hoike is not a web address. Copy the command from Hoʻike again.'); }
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && LOOPBACK.test(url.hostname))) throw new SetupProblem('--hoike must start with https://: over http the runner key could be read on the way.');
  if (url.username !== '' || url.password !== '') throw new SetupProblem('--hoike must not have a user name or password in it.');
  if (product !== undefined && !/^[A-Za-z0-9][A-Za-z0-9_-]{0,99}$/.test(product)) throw new SetupProblem('--product is not a product key. Copy the command from Hoʻike again.');
  return { hoike: new URL(url.origin), ...(product !== undefined ? { product } : {}), launch };
}

const askHoike = async (hoike: URL, key: string): Promise<boolean | undefined> => {
  try {
    await new RunnerClient({ baseUrl: hoike.origin, key }).heartbeat([]);
    return true;
  } catch (err) {
    return err instanceof KeyRefused ? false : undefined;
  }
};

/**
 * The keys this computer already has for this Hoʻike that Hoʻike still takes, by their SHA-256. The sign-in sends only those hashes: when one is
 * for the product that gets approved, Hoʻike makes no new key and says which to use.
 */
async function keysHeld(deps: SetupDeps, dir: string, hoike: URL): Promise<Map<string, string>> {
  const held = new Map<string, string>();
  for (const { place, record } of allProducts(dir)) {
    if (record.hoike !== hoike.origin || record.app === undefined || held.size >= 20) continue;
    const stored = readKeyFile(place.keyFile);
    if (!stored.ok || (await (deps.keyWorks ?? askHoike)(hoike, stored.key)) !== true) continue;
    held.set(createHash('sha256').update(stored.key, 'utf8').digest('hex'), stored.key);
  }
  return held;
}

/** Resolves to the exit code: 0 done (or Claude Code's own code, when it was started), 1 something to fix, which it has said. */
export async function runSetup(deps: SetupDeps): Promise<number> {
  const { say } = deps;
  try {
    return await setup(deps);
  } catch (err) {
    if (err instanceof SetupProblem) { say(err.message); return 1; }
    throw err;
  }
}

async function setup(deps: SetupDeps): Promise<number> {
  const { say } = deps;
  const options = readSetupOptions(deps.argv, deps.env);
  const { hoike } = options;
  const dir = configDirOf(deps.env, deps.home);

  // A product setup already signed this computer in for: the one named, or else the one set up from this folder.
  let product = options.product;
  if (product === undefined) product = allProducts(dir).find((p) => p.record.hoike === hoike.origin && p.record.folder === deps.cwd)?.record.product;
  let place: Place | undefined = product !== undefined ? placeOf(dir, hoike, product) : undefined;
  let record = place !== undefined ? readProduct(place.productFile) : undefined;
  let key: string | undefined;

  if (place !== undefined && record !== undefined) {
    if (record.app === undefined) {
      key = undefined; // a public app: no key was ever needed
    } else {
      const stored = readKeyFile(place.keyFile);
      if (stored.ok) {
        const works = await (deps.keyWorks ?? askHoike)(hoike, stored.key);
        if (works === false) { say('Hoʻike no longer takes the runner key this computer has (it was revoked). Signing in again for a new one.'); record = undefined; }
        else key = stored.key;
      } else if (!stored.missing) {
        say(`Not using the stored runner key: ${stored.problem} Signing in again for a new one; revoke the old key in Hoʻike, Settings, Runners.`);
        record = undefined;
      } else {
        record = undefined;
      }
    }
  } else {
    record = undefined;
  }

  if (record === undefined) {
    const heldKeys = await keysHeld(deps, dir, hoike);
    const signIn: DeviceDeps = { hoike, product, heldKeys, deviceName: deps.hostname, fetch: deps.fetch, sleep: deps.sleep, now: deps.now, say, openBrowser: deps.openBrowser };
    const got = await deviceSignIn(signIn);
    place = placeOf(dir, hoike, got.product.key);
    record = { hoike: hoike.origin, product: got.product.key, productName: plain(got.product.name), folder: deps.cwd, ...(got.runner !== undefined ? { app: got.runner.appUrl } : {}) };
    if (got.runner !== undefined) {
      // A new key: a runner still going with the old one is stopped first.
      const before = readKeyFile(place.keyFile);
      if (!before.ok || before.key !== got.runner.key) await deps.runners.stop(place);
      writeKeyFile(place.keyFile, got.runner.key);
      key = got.runner.key;
    } else {
      rmSync(place.keyFile, { force: true });
    }
    writeProduct(place, record);
    say(`This computer is signed in to Hoʻike for ${record.productName}.`);
  } else if (record.folder !== deps.cwd) {
    writeProduct(place!, { ...record, folder: deps.cwd });
  }
  const here: Place = place!;
  const product_: ProductRecord = record;

  // The runner.
  if (product_.app === undefined) {
    say(`${product_.productName} is on a public address, so Hoʻike opens it itself. Nothing needs to run on this computer.`);
  } else if (key !== undefined) {
    const input = { hoike: hoike.origin, app: product_.app };
    const pid = deps.runners.running(here);
    if (pid !== undefined && deps.runners.current?.(here, input) !== false) {
      say(`The runner is already running (process ${String(pid)}), testing ${product_.app}.`);
    } else {
      const started = await deps.runners.start(here, input);
      if (!started.ok) {
        say('The runner stopped as soon as it started. It said:');
        say(started.said === '' ? '(nothing)' : started.said);
        say(`Fix that, then run setup again. Its log: ${here.logFile}`);
        return 1;
      }
      say(`The runner is running in the background (process ${String(started.pid)}), testing ${product_.app}. It takes work while your app answers there.`);
    }
    if (deps.runners.registered?.(here) === true) say('It is registered to start again after a restart, when you log in.');
    say(`  hoike-runner status   shows it; hoike-runner stop   stops it. Its log: ${here.logFile}`);
  }

  // Claude Code.
  const mcpUrl = `${hoike.origin}/mcp`;
  const bin = deps.claude.find();
  if (bin === undefined) {
    say('Claude Code isn’t installed on this computer, so Hoʻike isn’t added to it yet. Install Claude Code (https://claude.com/claude-code), then run this in this folder:');
    say(`  ${mcpAddLine(mcpUrl)}`);
    return 0;
  }
  const added = deps.claude.addMcp(bin, mcpUrl, deps.cwd);
  if (!added.ok) {
    say(`Claude Code didn’t add Hoʻike: ${plain(added.said)}`);
    say(`Run this in this folder to add it yourself: ${mcpAddLine(mcpUrl)}`);
    return 1;
  }
  say(added.already ? 'Hoʻike is already added to Claude Code for this folder.' : 'Added Hoʻike to Claude Code for this folder. It asks you to sign in to Hoʻike the first time it uses it.');

  if (!options.launch) {
    say(RESTART_LINE);
    return 0;
  }
  say('Starting Claude Code…');
  return deps.claude.launch(bin, firstPrompt(product_.product), deps.cwd);
}

// ---- stop and status

export async function runStop(deps: { argv: readonly string[]; env: NodeJS.ProcessEnv; home: string; say: (line: string) => void; runners: Runners }): Promise<number> {
  const only = productFlag(deps.argv);
  if (only === null) { deps.say('Usage: hoike-runner stop [--product <product key>]'); return 2; }
  const chosen = allProducts(configDirOf(deps.env, deps.home)).filter((p) => only === undefined || p.record.product === only);
  let stopped = 0;
  for (const { place, record } of chosen) {
    if (await deps.runners.stop(place)) { deps.say(`Stopped the runner for ${record.productName}.`); stopped++; }
  }
  if (stopped === 0) deps.say(only === undefined ? 'No runner is running.' : `No runner is running for ${only}.`);
  return 0;
}

export function runStatus(deps: { argv: readonly string[]; env: NodeJS.ProcessEnv; home: string; say: (line: string) => void; runners: Runners }): number {
  const only = productFlag(deps.argv);
  if (only === null) { deps.say('Usage: hoike-runner status [--product <product key>]'); return 2; }
  const chosen = allProducts(configDirOf(deps.env, deps.home)).filter((p) => only === undefined || p.record.product === only);
  if (chosen.length === 0) { deps.say('This computer isn’t set up for any product. Run the setup command Hoʻike gives you.'); return 0; }
  for (const { place, record } of chosen) {
    if (record.app === undefined) { deps.say(`${record.productName} (${record.product}): on a public address, no runner needed.`); continue; }
    const pid = deps.runners.running(place);
    const after = deps.runners.registered?.(place) === true
      ? 'Registered to start when you log in.'
      : 'Not registered to start after a restart.';
    deps.say(pid !== undefined
      ? `${record.productName} (${record.product}): running, process ${String(pid)}, testing ${record.app} for ${record.hoike}. ${after} Log: ${place.logFile}`
      : `${record.productName} (${record.product}): not running. ${after} Run setup again in ${record.folder} to start it.`);
  }
  return 0;
}

/** The product named with --product, undefined for all of them, null for anything else given. */
function productFlag(argv: readonly string[]): string | undefined | null {
  if (argv.length === 0) return undefined;
  const m = /^--product(?:=(.+))?$/.exec(argv[0]!);
  if (m === null) return null;
  const value = m[1] ?? argv[1];
  if (value === undefined || argv.length > (m[1] !== undefined ? 1 : 2)) return null;
  return value;
}
