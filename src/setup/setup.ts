import { createHash } from 'node:crypto';
import { rmSync } from 'node:fs';
import { KeyRefused, RunnerClient } from '../serve/client.js';
import type { Installed } from './app.js';
import { join } from 'node:path';
import { mcpAddByHandLine, mcpEntryJson, type ClaudeCode } from './claude.js';
import { deviceSignIn, plain, SetupProblem, type DeviceDeps, type SignedIn } from './device.js';
import { agentProductOf, allProducts, configDirOf, ownFolder, placeOf, readKeyFile, readProduct, setAgentProduct, writeKeyFile, writePrivateFile, writeProduct, type Place } from './files.js';
import type { Runners } from './process.js';

// hoike-runner setup [--hoike <address>] [--product <key>] [--agent-only | --runner-only] [--no-launch]
//   1. signs this computer in: a short code, approved in a browser on this or any other computer (no secret pasted);
//   2. for an app on this computer or network: keeps the runner key in the user's config folder, readable by them only, and never prints it;
//   3. registers the runner as a per-user service, so it comes back after a restart, and starts it (`hoike-runner stop`, `hoike-runner status`);
//   4. adds Hoʻike's MCP server to Claude Code for this folder, with an access token for this product alone that the same sign-in gave;
//   5. starts Claude Code here with the first prompt (not with --no-launch).
// --agent-only does 4 and 5 (the computer with Claude Code, when the app runs on another); --runner-only does 2 and 3 (the computer next to the app).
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
  /** Puts the runner's own copy and the `hoike-runner` command on this computer. Absent: nothing is copied. */
  install?: () => Installed;
}

/** `runner`: set up the runner here (not with --agent-only). `agent`: set up Claude Code here (not with --runner-only). */
interface SetupOptions { hoike: URL; product?: string; launch: boolean; runner: boolean; agent: boolean }

const USAGE = 'Usage: hoike-runner setup [--hoike <Hoʻike address>] [--product <product key>] [--agent-only | --runner-only] [--no-launch]';
const LOOPBACK = /^(localhost|.*\.localhost|127(\.\d{1,3}){3}|\[::1\])$/;

export function readSetupOptions(argv: readonly string[], env: NodeJS.ProcessEnv): SetupOptions {
  let hoike = env['HOIKE_URL']?.trim() || DEFAULT_HOIKE;
  let product: string | undefined;
  let launch = true;
  let agentOnly = false;
  let runnerOnly = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '--no-launch') { launch = false; continue; }
    if (arg === '--agent-only') { agentOnly = true; continue; }
    if (arg === '--runner-only') { runnerOnly = true; continue; }
    const m = /^--(hoike|product)(?:=([\s\S]*))?$/.exec(arg);
    if (m === null) throw new SetupProblem(`setup takes --hoike, --product, --agent-only, --runner-only and --no-launch, and argument ${String(i + 1)} is none of them. ${USAGE}`);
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
  if (agentOnly && runnerOnly) throw new SetupProblem(`Give --agent-only or --runner-only, not both: without either, setup does both. ${USAGE}`);
  return { hoike: new URL(url.origin), ...(product !== undefined ? { product } : {}), launch, runner: !agentOnly, agent: !runnerOnly };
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
  const mcpUrl = `${hoike.origin}/mcp`;

  // A product setup already signed this computer in for: the one named, or else the one set up from this folder.
  let product = options.product;
  if (product === undefined) product = allProducts(dir).find((p) => p.record.hoike === hoike.origin && p.record.folder === deps.cwd)?.record.product;
  const agentProduct = options.agent ? agentProductOf(dir, hoike, deps.cwd) : undefined;
  if (product === undefined) product = agentProduct;
  let place: Place | undefined = product !== undefined ? placeOf(dir, hoike, product) : undefined;
  // The runner's side: what this computer has already, when it is to run one. Undefined: a sign-in is needed for it.
  let record = options.runner && place !== undefined ? readProduct(place.productFile) : undefined;
  let key: string | undefined;

  if (place !== undefined && record !== undefined && record.app !== undefined) {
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
  const needRunner = options.runner && record === undefined;

  // Claude Code's side: it needs a token from the sign-in unless it already has one here, for this Hoʻike and this product, that still works.
  const bin = options.agent ? deps.claude.find() : undefined;
  const needAgent = bin !== undefined && (agentProduct === undefined || agentProduct !== product || deps.claude.hasToken?.(bin, mcpUrl, deps.cwd) !== true);

  let productKey = record?.product ?? product;
  let productName = record?.productName ?? product;
  let agent: SignedIn['agent'];
  if (needRunner || needAgent) {
    const heldKeys = needRunner ? await keysHeld(deps, dir, hoike) : undefined;
    const signIn: DeviceDeps = {
      hoike, product: productKey, ...(heldKeys !== undefined ? { heldKeys } : {}), runner: needRunner, agent: needAgent,
      deviceName: deps.hostname, fetch: deps.fetch, sleep: deps.sleep, now: deps.now, say, openBrowser: deps.openBrowser,
    };
    const got = await deviceSignIn(signIn);
    productKey = got.product.key;
    productName = plain(got.product.name);
    agent = got.agent;
    if (needRunner) {
      place = placeOf(dir, hoike, got.product.key);
      record = { hoike: hoike.origin, product: got.product.key, productId: got.product.id, productName, folder: deps.cwd, ...(got.runner !== undefined ? { app: got.runner.appUrl } : {}) };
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
    }
    say(`This computer is signed in to Hoʻike for ${productName}.`);
  } else if (record !== undefined && record.folder !== deps.cwd) {
    writeProduct(place!, { ...record, folder: deps.cwd });
  }

  // The runner.
  if (options.runner && record !== undefined) {
    const here: Place = place!;
    if (record.app === undefined) {
      say(`${record.productName} is on a public address, so Hoʻike opens it itself. Nothing needs to run on this computer.`);
    } else if (key !== undefined) {
      const input = { hoike: hoike.origin, app: record.app };
      const installed = deps.install?.() ?? { kind: 'none' as const };
      const replaced = installed.kind === 'installed' && installed.changed;
      sayInstalled(say, installed);
      // Other products' runners on this computer still run the replaced copy.
      if (replaced) await restartOthers(deps, dir, here);
      const pid = deps.runners.running(here);
      if (pid !== undefined && !(replaced && deps.runners.canReplace?.(here) !== false) && deps.runners.current?.(here, input) !== false) {
        say(`The runner is already running (process ${String(pid)}), testing ${record.app}.`);
      } else {
        const started = await deps.runners.start(here, input);
        if (!started.ok) {
          say('The runner stopped as soon as it started. It said:');
          say(started.said === '' ? '(nothing)' : started.said);
          say(`Fix that, then run setup again. Its log: ${here.logFile}`);
          return 1;
        }
        say(`The runner is running in the background (process ${String(started.pid)}), testing ${record.app}. It takes work while your app answers there.`);
      }
      if (deps.runners.registered?.(here) === true) say('It is registered to start again after a restart, when you log in.');
      say(`  hoike-runner status   shows it; hoike-runner stop   stops it. Its log: ${here.logFile}`);
    }
  }

  if (!options.agent) {
    say('Claude Code wasn’t set up here (--runner-only). On the computer where you use Claude Code, run the same command with --agent-only instead.');
    return 0;
  }

  // Claude Code.
  if (bin === undefined) {
    say('Claude Code isn’t installed on this computer, so Hoʻike isn’t added to it. If you use Claude Code on another computer, run the same command there with --agent-only.');
    say('Or install Claude Code here (https://claude.com/claude-code) and run this setup again.');
    return 0;
  }
  const token = agent !== undefined && 'token' in agent ? agent.token : undefined;
  if (agent !== undefined && 'refused' in agent) say(agent.refused);
  const added = needAgent ? deps.claude.addMcp(bin, mcpUrl, deps.cwd, token) : { ok: true as const, already: true };
  if (!added.ok) {
    say(`Claude Code didn’t add Hoʻike: ${plain(added.said)}`);
    if (token !== undefined) {
      // The access is not shown and not passed as an argument: it goes to a file only this user can read, which Claude Code reads on its standard input.
      const file = join(dir, `claude-code-${/^[A-Za-z0-9_-]{1,100}$/.test(productKey ?? '') ? productKey! : 'hoike'}.json`);
      ownFolder(dir);
      writePrivateFile(file, mcpEntryJson(mcpUrl, token));
      say('To add it yourself, run this in this folder, from a terminal outside Claude Code, then delete the file (it holds Hoʻike’s access for this folder):');
      say(`  ${mcpAddByHandLine(file)}`);
      say('Or run this setup again from a terminal outside Claude Code. If it says the same, tell Hoʻike’s support what it said.');
      return 1;
    }
    say('Run this setup again. If it says the same, tell Hoʻike’s support what it said.');
    return 1;
  }
  if (token !== undefined) setAgentProduct(dir, hoike, deps.cwd, productKey!);
  if (added.already) say('Hoʻike is already added to Claude Code for this folder.');
  else if (token !== undefined) say(`Added Hoʻike to Claude Code for this folder, for ${productName ?? 'this product'} only. Its access is listed in Hoʻike, Settings, Access tokens, as “Claude Code on ${plain(deps.hostname)}”.`);
  else say('Added Hoʻike to Claude Code for this folder. It asks you to sign in to Hoʻike the first time it uses it.');

  if (!options.launch) {
    say(RESTART_LINE);
    return 0;
  }
  say('Starting Claude Code…');
  return deps.claude.launch(bin, firstPrompt(productKey ?? ''), deps.cwd);
}

function sayInstalled(say: (line: string) => void, installed: Installed): void {
  if (installed.kind === 'failed') {
    say(`The runner couldn’t be installed on this computer (${installed.why}). ${installed.kept ? 'The copy installed before is kept.' : 'It runs from where this command downloaded it.'} Run setup again to try again.`);
    return;
  }
  if (installed.kind !== 'installed') return;
  if (installed.notWritten !== undefined) say(`${installed.notWritten} Run the runner as: node ${installed.command}`);
  else if (installed.pathLine !== undefined) say(`The hoike-runner command is ${installed.command}, in a folder that isn’t on your PATH. Add this line to your shell’s startup file: ${installed.pathLine}`);
  else say(`The hoike-runner command is installed (${installed.command}).`);
}

/** Starts again every other runner that is going, so that none keeps running a copy that was replaced. */
async function restartOthers(deps: SetupDeps, dir: string, here: Place): Promise<void> {
  for (const { place, record } of allProducts(dir)) {
    if (place.name === here.name || record.app === undefined || deps.runners.running(place) === undefined || deps.runners.canReplace?.(place) === false) continue;
    const started = await deps.runners.start(place, { hoike: record.hoike, app: record.app });
    deps.say(started.ok ? `Restarted the runner for ${record.productName} with the new version.` : `The runner for ${record.productName} didn’t start again. Run setup in ${record.folder}.`);
  }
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
