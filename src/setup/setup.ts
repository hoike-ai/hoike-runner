import { createHash } from 'node:crypto';
import { existsSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import type { AccountResponse } from '../contract/index.js';
import { KeyRefused, RunnerClient } from '../serve/client.js';
import type { AppCheck } from '../start/preflight.js';
import { inLine, shownAddress, whatChanged } from './account.js';
import type { Installed } from './app.js';
import { mcpAddByHandLine, mcpEntryJson, type ClaudeCode } from './claude.js';
import { deviceSignIn, plain, SetupProblem, type DeviceDeps, type SignedIn } from './device.js';
import { agentProductOf, allProducts, autoUpdateOn, configDirOf, ownFolder, placeOf, productOf, readClaims, readKeyFile, setAgentProduct, setAutoUpdate, writeKeyFile, writePrivateFile, writeProduct, type Place, type ProductRecord } from './files.js';
import type { Runner, Started } from './process.js';
import { browserFailed, proveJourney, proveReach, type JourneyProof, type ProofClient, type ProofDeps, type ReachProof } from './prove.js';
import { skillFileOf, writeSkill } from './skill.js';

// hoike-runner setup [--hoike <address>] [--product <key>] [--agent-only | --runner-only]
//   1. signs this computer in: a short code, approved in a browser on this or any other computer (no secret pasted). For an app on this computer or network, it keeps the runner
//      key in the user's config folder, readable by them only, and never prints it. Signed in already: it takes the product's name and address from the account (`account.ts`);
//   2. adds Hoʻike's MCP server to Claude Code for this folder, with an access token for this product alone that the same sign-in gave, and writes the current skill (`skill.ts`);
//   3. adds the product to this computer's one runner, which serves every product set up here (from any Hoʻike), registers it as a per-user service so it comes back after a
//      restart, and has it serve this one too (`hoike-runner stop`, `hoike-runner status`);
//   4. shows that it works: the runner opens the address, and a visitor's journey runs if the person wants it (`prove.ts`);
//   5. ends with the restart the coding agent needs.
// --agent-only does 2 (the computer with Claude Code, when the app runs on another); --runner-only does 3 and 4 (the computer next to the app).
// Running it again is safe: what is already done is kept.

export const DEFAULT_HOIKE = 'https://app.hoike.ai';
export const RESTART_LINE = 'Restart your coding agent in this folder, then say “continue with Hoʻike”.';

/** What setup asks Hoʻike with a runner key. */
export type SetupClient = ProofClient & Pick<RunnerClient, 'account'>;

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
  /** This computer's one runner. */
  runner: Runner;
  /** Moves a computer set up with one runner per product to the one runner (`migrate.ts`). Absent: nothing to move. */
  moveOld?: () => Promise<{ moved: boolean; started?: Started }>;
  claude: ClaudeCode;
  /** Asks the person at the terminal, and gives what they typed; undefined when they gave up. Absent: there is no terminal, and the outcome is written to `out` too. */
  ask?: ((prompt: string) => Promise<string | undefined>) | undefined;
  /** Writes a line to standard output, for the program that started setup. */
  out: (line: string) => void;
  /** The browser the runner would use, or how to get one. */
  browser: () => { ok: true } | { ok: false; problem: string };
  /** Whether anything answers at the app's address. */
  appAnswers: (app: URL) => Promise<AppCheck>;
  /** A seam for tests: Hoʻike, as it answers this runner key. */
  client?: (hoike: URL, key: string) => SetupClient;
  /**
   * Puts the runner's own copy and the `hoike-runner` command on this computer, holding the computer's lock. `stage`: a runner is going, running jobs from the copy in place, so
   * a new one waits beside it (`app.next`) until the runner is between jobs. Absent: nothing is copied.
   */
  install?: (how: { stage: boolean }) => Installed;
  /** Puts a copy waiting in `app.next` in place now, for a runner that is about to be started anyway. */
  switchStaged?: () => void;
  /** Seams for tests: this computer's kind, and the Node that runs setup (and will run the runner). */
  platform?: string;
  node?: string;
}

/** `runner`: set up the runner here (not with --agent-only). `agent`: set up Claude Code here (not with --runner-only). */
/** `autoUpdate`: given only with --auto-update or --no-auto-update; otherwise what the product file says is kept. */
interface SetupOptions { hoike: URL; product?: string; runner: boolean; agent: boolean; autoUpdate?: boolean }

export const SETUP_USAGE = 'Usage: hoike-runner setup [--hoike <Hoʻike address>] [--product <product key>] [--agent-only | --runner-only] [--no-auto-update | --auto-update]';
const LOOPBACK = /^(localhost|.*\.localhost|127(\.\d{1,3}){3}|\[::1\])$/;

export function readSetupOptions(argv: readonly string[], env: NodeJS.ProcessEnv): SetupOptions {
  let hoike = env['HOIKE_URL']?.trim() || DEFAULT_HOIKE;
  let product: string | undefined;
  let agentOnly = false;
  let runnerOnly = false;
  let autoUpdate: boolean | undefined;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '--auto-update' || arg === '--no-auto-update') {
      if (autoUpdate !== undefined && autoUpdate !== (arg === '--auto-update')) throw new SetupProblem(`Give --auto-update or --no-auto-update, not both. ${SETUP_USAGE}`);
      autoUpdate = arg === '--auto-update';
      continue;
    }
    if (arg === '--agent-only') { agentOnly = true; continue; }
    if (arg === '--runner-only') { runnerOnly = true; continue; }
    const m = /^--(hoike|product)(?:=([\s\S]*))?$/.exec(arg);
    if (m === null) throw new SetupProblem(`setup takes --hoike, --product, --agent-only, --runner-only, --auto-update and --no-auto-update, and argument ${String(i + 1)} is none of them. ${SETUP_USAGE}`);
    const value = (m[2] ?? argv[++i])?.trim();
    if (value === undefined || value === '') throw new SetupProblem(`--${m[1]!} needs a value after it. ${SETUP_USAGE}`);
    if (m[1] === 'hoike') hoike = value;
    else product = value;
  }
  let url: URL;
  try { url = new URL(hoike); } catch { throw new SetupProblem('--hoike is not a web address. Copy the command from Hoʻike again.'); }
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && LOOPBACK.test(url.hostname))) throw new SetupProblem('--hoike must start with https://: over http the runner key could be read on the way.');
  if (url.username !== '' || url.password !== '') throw new SetupProblem('--hoike must not have a user name or password in it.');
  if (product !== undefined && !/^[A-Za-z0-9][A-Za-z0-9_-]{0,99}$/.test(product)) throw new SetupProblem('--product is not a product key. Copy the command from Hoʻike again.');
  if (agentOnly && runnerOnly) throw new SetupProblem(`Give --agent-only or --runner-only, not both: without either, setup does both. ${SETUP_USAGE}`);
  return { hoike: new URL(url.origin), ...(product !== undefined ? { product } : {}), runner: !agentOnly, agent: !runnerOnly, ...(autoUpdate !== undefined ? { autoUpdate } : {}) };
}

const mcpUrlOf = (hoike: URL): string => `${hoike.origin}/mcp`;
const clientOf = (deps: SetupDeps, hoike: URL, key: string): SetupClient => (deps.client ?? ((h, k) => new RunnerClient({ baseUrl: h.origin, key: k })))(hoike, key);

/** What setup says first: what it does, and that the coding agent needs one restart, with why. */
const firstLine = ({ runner, agent }: SetupOptions): string => (agent
  ? `This connects this folder${runner ? ', updates the Hoʻike skill and checks the runner' : ' and updates the Hoʻike skill'}. Your coding agent needs one restart afterward: it reads its connections only when it starts. (A changed skill it picks up by itself.)`
  : 'This sets up the runner on this computer and checks it.');

/** What the account says of the key's product. `refused`: Hoʻike doesn't take the key any more. `no_answer`: it couldn't be asked. */
const askAccount = async (deps: SetupDeps, hoike: URL, key: string): Promise<AccountResponse | 'refused' | 'no_answer'> => {
  try {
    return await clientOf(deps, hoike, key).account();
  } catch (err) {
    return err instanceof KeyRefused ? 'refused' : 'no_answer';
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
    if (!stored.ok || typeof (await askAccount(deps, hoike, stored.key)) === 'string') continue;
    held.set(createHash('sha256').update(stored.key, 'utf8').digest('hex'), stored.key);
  }
  return held;
}

/** Resolves to the exit code: 0 done, 1 something to fix, which it has said. */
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
  // There is no runner for Windows. Adding Hoʻike to Claude Code alone (--agent-only) needs none, and goes on.
  if (options.runner && (deps.platform ?? process.platform) === 'win32') throw new SetupProblem('Hoʻike’s runner doesn’t run on Windows yet, so run this setup in WSL, or on a Mac or Linux computer.');
  say(firstLine(options));
  // A version manager's Node is a versioned path, which the service and the command keep.
  if (options.runner && /[/\\]\.nvm[/\\]/.test(deps.node ?? process.execPath)) {
    say(`This Node comes from nvm (${deps.node ?? process.execPath}), and the runner keeps using that version. If you remove it, run setup again with the Node you have then.`);
  }
  const { hoike } = options;
  const dir = configDirOf(deps.env, deps.home);

  // A product setup already signed this computer in for: the one named, or else the one set up from this folder.
  let product = options.product;
  if (product === undefined) product = allProducts(dir).find((p) => p.record.hoike === hoike.origin && p.record.folder === deps.cwd)?.record.product;
  const agentProduct = options.agent ? agentProductOf(dir, hoike, deps.cwd) : undefined;
  if (product === undefined) product = agentProduct;
  let place: Place | undefined = product !== undefined ? placeOf(dir, hoike, product) : undefined;
  // The runner's side: what this computer has already, when it is to run one. Undefined: a sign-in is needed for it.
  let record = options.runner && place !== undefined ? productOf(place) : undefined;
  let key: string | undefined;
  // Whether the runner must start again to serve what changed here: a product added, a new key, another app address, or a product it had stopped serving.
  let changed = false;

  if (place !== undefined && record !== undefined) {
    const stored = readKeyFile(place.keyFile);
    const account = stored.ok ? await askAccount(deps, hoike, stored.key) : undefined;
    if (!stored.ok) {
      // With no key there is no way to ask what the account says now, for a product on a public address too: the sign-in says it.
      if (!stored.missing) say(`Not using the stored runner key: ${stored.problem} Signing in again for a new one; revoke the old key in Hoʻike, on Runners.`);
      record = undefined;
    } else if (account === 'refused') {
      say('Hoʻike no longer takes the runner key this computer has (it was revoked). Signing in again for a new one.');
      record = undefined;
    } else {
      key = stored.key;
      if (account === 'no_answer') say(`Hoʻike didn’t say what the account has now, so this goes on with what this computer has: ${record.productName}${record.app !== undefined ? ` at ${shownAddress(record.app)}` : ''}.`);
      else if (account?.product !== undefined) {
        const now = inLine(record, account.product);
        for (const line of whatChanged(record, now)) say(line);
        if (now.app !== record.app) changed = true;
        record = now;
        writeProduct(place, record);
      }
    }
  }
  const needRunner = options.runner && record === undefined;

  // Claude Code's side: it needs a token from the sign-in unless it already has one here, for this Hoʻike and this product, that still works.
  const bin = options.agent ? deps.claude.find() : undefined;
  const needAgent = bin !== undefined && (agentProduct === undefined || agentProduct !== product || deps.claude.hasToken?.(bin, mcpUrlOf(hoike), deps.cwd) !== true);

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
      const before = productOf(place);
      record = { hoike: hoike.origin, product: got.product.key, productId: got.product.id, productName, folder: deps.cwd, ...(got.runner !== undefined ? { app: got.runner.appUrl } : {}) };
      if (got.runner !== undefined) {
        const had = readKeyFile(place.keyFile);
        if (!had.ok || had.key !== got.runner.key) changed = true;
        writeKeyFile(place.keyFile, got.runner.key);
        key = got.runner.key;
      } else {
        rmSync(place.keyFile, { force: true });
      }
      if (before?.app !== record.app || before?.paused === true) changed = true;
      writeProduct(place, record);
      if (before !== undefined) for (const line of whatChanged(before, record)) say(line);
    }
    say(`This computer is signed in to Hoʻike for ${productName}.`);
  } else if (record !== undefined && (record.folder !== deps.cwd || record.paused === true)) {
    // Set up again for a product the runner had stopped serving: it serves it again.
    if (record.paused === true) changed = true;
    const { paused: _was, ...rest } = record;
    record = { ...rest, folder: deps.cwd };
    writeProduct(place!, record);
  }

  // Auto-update is the runner's, for every product: it reads it at each offer, so a runner already going needs no restart for it.
  if (options.runner && record !== undefined && options.autoUpdate !== undefined) setAutoUpdate(dir, options.autoUpdate);

  // This folder: Hoʻike's connection, and the skill as this Hoʻike has it now.
  let connected: Connected = options.agent ? 'not_installed' : 'elsewhere';
  if (bin !== undefined) {
    connected = connectFolder(deps, dir, { bin, hoike, productKey, productName, needed: needAgent, agent });
    await updateSkill(deps, hoike);
  }

  if (record !== undefined && record.app === undefined) {
    say(`${record.productName} is on a public address, so Hoʻike opens it itself. Nothing needs to run on this computer for it.`);
    // It was served until now: the runner goes on for the others, or has nothing left to do.
    if (changed && servedOf(dir).length === 0) await deps.runner.stop();
    else if (changed) await reloadRunner(deps.runner, say);
  }

  // Whether it all works.
  let reach: ReachProof | undefined;
  let journey: JourneyProof | undefined;
  if (record?.app !== undefined && key !== undefined) {
    const { app } = record;
    // A runner that is going found its browser when it started; one that is about to start would only stop again without one.
    const browser = deps.runner.running() === undefined ? deps.browser() : { ok: true as const };
    if (!browser.ok) reach = browserFailed(say, app, browser.problem);
    else if (!(await startServing(deps, dir, { place: place!, record: { ...record, app }, changed }))) {
      reach = { state: 'not_opened', address: shownAddress(app), reason: 'The runner stopped as soon as it started.' };
    } else {
      const proof: ProofDeps = {
        client: clientOf(deps, hoike, key), app, say, sleep: deps.sleep, now: deps.now, appAnswers: deps.appAnswers, ask: deps.ask,
      };
      reach = await proveReach(proof);
      if (reach.state === 'opened') journey = await proveJourney(proof);
    }
  }

  const works = connected !== 'failed' && (reach === undefined || reach.state === 'opened') && journey?.state !== 'failed' && journey?.state !== 'stopped';
  const next = NEXT[connected];
  // With no terminal it is a program that reads this, often an agent: the outcome as one JSON object on standard output. It names the product by its key, never by its name: any
  // Admin of the product sets the name, and words of theirs must not become instructions in this person's project (S1 N2).
  if (deps.ask === undefined) {
    deps.out(JSON.stringify({
      ok: works, product: productKey, folder: deps.cwd, codingAgent: connected,
      ...(reach !== undefined ? { reach } : {}), ...(journey !== undefined ? { visitorJourney: journey } : {}), next,
    }));
  }
  say(next);
  return works ? 0 : 1;
}

/** What became of the coding agent on this computer: `elsewhere` with --runner-only, `not_installed` when there is no Claude Code. */
type Connected = 'connected' | 'failed' | 'not_installed' | 'elsewhere';

/** Setup's last line. */
const NEXT: Record<Connected, string> = {
  connected: RESTART_LINE,
  failed: 'Hoʻike isn’t connected to Claude Code in this folder yet. Add it as said above, then restart Claude Code here.',
  not_installed: 'Claude Code isn’t installed on this computer, so Hoʻike isn’t added to it. If you use Claude Code on another computer, run the same command there with --agent-only. '
    + 'Or install Claude Code here (https://claude.com/claude-code) and run this setup again.',
  elsewhere: 'Claude Code wasn’t set up here (--runner-only). On the computer where you use Claude Code, run the same command with --agent-only instead.',
};

/** Adds Hoʻike to Claude Code for this folder, with the access the sign-in gave (`agent`), and says how that went. Not `needed`: Claude Code has access that works. */
function connectFolder(deps: SetupDeps, dir: string, at: { bin: string; hoike: URL; productKey: string | undefined; productName: string | undefined; needed: boolean; agent: SignedIn['agent'] }): 'connected' | 'failed' {
  const { say } = deps;
  const { agent, productKey, productName } = at;
  const mcpUrl = mcpUrlOf(at.hoike);
  const token = agent !== undefined && 'token' in agent ? agent.token : undefined;
  if (agent !== undefined && 'refused' in agent) say(agent.refused);
  const added = at.needed ? deps.claude.addMcp(at.bin, mcpUrl, deps.cwd, token) : { ok: true as const, already: true };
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
    } else {
      say('Run this setup again. If it says the same, tell Hoʻike’s support what it said.');
    }
    return 'failed';
  }
  if (token !== undefined) setAgentProduct(dir, at.hoike, deps.cwd, productKey!);
  if (added.already) say('Hoʻike is already added to Claude Code for this folder.');
  else if (token !== undefined) say(`Added Hoʻike to Claude Code for this folder, for ${productName ?? 'this product'} only. Its access is listed in Hoʻike, Settings › Connections, as “Claude Code on ${plain(deps.hostname)}${productName ? ` · ${plain(productName)}` : ''}”.`);
  else say('Added Hoʻike to Claude Code for this folder. It asks you to sign in to Hoʻike the first time it uses it.');
  return 'connected';
}

async function updateSkill(deps: SetupDeps, hoike: URL): Promise<void> {
  const got = await writeSkill({ hoike, file: skillFileOf(deps.env, deps.home), fetch: deps.fetch });
  if (!got.ok) deps.say(`The Hoʻike skill wasn’t updated: ${got.why}. Run setup again to try again.`);
  else deps.say(got.changed ? `Wrote the current Hoʻike skill (version ${got.version}).` : `The Hoʻike skill is up to date (version ${got.version}).`);
}

/** Has this computer's one runner serve the product, starting it when it isn't going. False: it stopped at once, which is said. */
async function startServing(deps: SetupDeps, dir: string, at: { place: Place; record: ProductRecord & { app: string }; changed: boolean }): Promise<boolean> {
  const { say, runner } = deps;
  const { place, record, changed } = at;
  // A runner that is going runs its jobs from the copy in place: a new copy waits beside it, and goes in place when the runner is between jobs.
  const installed = deps.install?.({ stage: runner.running() !== undefined }) ?? { kind: 'none' as const };
  const staged = installed.kind === 'installed' && installed.staged === true;
  const replaced = installed.kind === 'installed' && installed.changed && !staged;
  sayInstalled(say, installed);
  // A computer set up when each product had a runner of its own: moved to one runner, which starts serving all of them, this one included.
  const moved = await deps.moveOld?.();
  let started = moved?.started;
  const pid = runner.running();
  // A runner that is going is not stopped for this: it is asked to serve what the config says now, and to start again as a new copy once no product holds a job. The other
  // products' jobs go on. A runner from before it could be asked is started again instead.
  let asked = false;
  if (started === undefined && pid !== undefined && !(replaced && runner.canReplace?.() !== false) && runner.current?.() !== false) {
    asked = (!changed || (await runner.reload?.(reloadFailed(say))) === true) && (!staged || (await runner.restartWhenIdle?.()) === true);
  }
  if (asked) {
    say(changed
      ? `The runner (process ${String(pid)}) serves ${record.productName} now, testing ${record.app}. Any job it was running for another product goes on.`
      : `The runner is already running (process ${String(pid)}), testing ${record.app} for ${record.productName}.`);
    if (staged) say('It starts again as the copy just installed once no product holds a job.');
  } else {
    if (started === undefined && staged) deps.switchStaged?.();
    started ??= await runner.start();
    if (!started.ok) {
      say('The runner stopped as soon as it started. It said:');
      say(started.said === '' ? '(nothing)' : started.said);
      say(`Fix that, then run setup again. Its log: ${runner.logFile}`);
      return false;
    }
    const others = servedOf(dir).filter((p) => p.place.name !== place.name).map((p) => p.record.productName);
    say(others.length === 0
      ? `The runner is running in the background (process ${String(started.pid)}), testing ${record.app}. It takes work while your app answers there.`
      : `The runner is running in the background (process ${String(started.pid)}), testing ${record.app} for ${record.productName}, and serving ${others.join(', ')} as before. It takes each product’s work while its app answers.`);
  }
  if (runner.registered?.() === true) say('It is registered to start again after a restart, when you log in.');
  say(`  hoike-runner status   shows it; hoike-runner stop   stops it. Its log: ${runner.logFile}`);
  say(autoUpdateLine(autoUpdateOn(dir), record.product));
  return true;
}

/** What setup says about updates: on, with how to turn it off; or off, with how to update and how to turn it on. It is the runner's, for every product it serves. */
export function autoUpdateLine(on: boolean, product: string): string {
  const flag = `hoike-runner setup --product ${product}`;
  return on
    ? `It updates itself between jobs when Hoʻike has a new runner release. To turn that off: ${flag} --no-auto-update`
    : `Auto-update is off: when Hoʻike has a new runner release, the runner says so in its log. Update it with: hoike-runner update. To turn auto-update on: ${flag} --auto-update`;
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

// ---- stop and status

/** The products the runner serves now: set up for an app here, and not stopped with --product. */
export const servedOf = (dir: string): ReturnType<typeof allProducts> => allProducts(dir).filter((p) => p.record.app !== undefined && p.record.paused !== true);

interface StopDeps { argv: readonly string[]; env: NodeJS.ProcessEnv; home: string; say: (line: string) => void; runner: Runner }

/** `stop`: the runner, for every product. `stop --product X`: it stops serving X alone, and goes on for the others. Setup for X again serves it again. */
export async function runStop(deps: StopDeps): Promise<number> {
  const only = productFlag(deps.argv);
  if (only === null) { deps.say('Usage: hoike-runner stop [--product <product key>]'); return 2; }
  const dir = configDirOf(deps.env, deps.home);
  if (only === undefined) {
    deps.say(await deps.runner.stop() ? 'Stopped the runner.' : 'No runner is running.');
    return 0;
  }
  const chosen = servedOf(dir).filter((p) => p.record.product === only);
  if (chosen.length === 0) { deps.say(`The runner doesn’t serve ${only}.`); return 0; }
  for (const { place, record } of chosen) writeProduct(place, { ...record, paused: true });
  const left = servedOf(dir);
  const names = chosen.map((p) => p.record.productName).join(', ');
  if (left.length === 0) {
    await deps.runner.stop();
    deps.say(`Stopped the runner: ${names} was all it served. To serve it again, run setup for it again.`);
    return 0;
  }
  const done = await reloadRunner(deps.runner, deps.say);
  if (!done.ok) { deps.say(`Stopped serving ${names}, but the runner didn’t start again for the others. It said: ${done.said}`); return 1; }
  deps.say(`Stopped serving ${names}${done.asked ? ' once the job it holds for it, if any, is over' : ''}. The runner goes on for ${left.map((p) => p.record.productName).join(', ')}. To serve ${names} again, run setup for it again.`);
  return 0;
}

/** What a command says when the runner took its reload and couldn't do it: it is started again instead. */
const reloadFailed = (say: ((line: string) => void) | undefined) => (why: string): void => {
  say?.(`The runner couldn’t serve what its config says now (${why}): it starts again instead.`);
};

/**
 * The runner serves what its config says now: a runner that is going is asked to (its jobs go on); one from before it could be asked is started again. Nothing when none is
 * running. `asked`: the runner took the request.
 */
export async function reloadRunner(runner: Runner, say?: (line: string) => void): Promise<{ ok: true; asked: boolean } | { ok: false; said: string }> {
  if (runner.running() === undefined) return { ok: true, asked: false };
  if ((await runner.reload?.(reloadFailed(say))) === true) return { ok: true, asked: true };
  const started = await runner.start();
  return started.ok ? { ok: true, asked: false } : { ok: false, said: started.said === '' ? '(nothing)' : started.said };
}

/** When something happened, said plainly: minutes, hours or days ago. */
function ago(iso: string, now: number): string {
  const ms = now - Date.parse(iso);
  if (!Number.isFinite(ms)) return 'at a time it couldn’t read';
  if (ms < 90_000) return 'just now';
  if (ms < 90 * 60_000) return `${String(Math.round(ms / 60_000))} minutes ago`;
  if (ms < 36 * 3_600_000) return `${String(Math.round(ms / 3_600_000))} hours ago`;
  return `${String(Math.round(ms / 86_400_000))} days ago`;
}

export function runStatus(deps: StopDeps & {
  now?: () => number;
  /** The version and build of the `hoike-runner` being run. */
  build?: string;
  /** The Node paths setup wrote into the command and the service file (`stored-node.ts`). */
  storedNodes?: () => string[];
}): number {
  const only = productFlag(deps.argv);
  if (only === null) { deps.say('Usage: hoike-runner status [--product <product key>]'); return 2; }
  if (deps.build !== undefined) deps.say(`hoike-runner ${deps.build}`);
  const dir = configDirOf(deps.env, deps.home);
  const chosen = allProducts(dir).filter((p) => only === undefined || p.record.product === only);
  if (chosen.length === 0) { deps.say(only === undefined ? 'This computer isn’t set up for any product. Run the setup command Hoʻike gives you.' : `This computer isn’t set up for ${only}.`); return 0; }
  const { runner } = deps;
  const pid = runner.running();
  const after = runner.registered?.() === true ? 'Registered to start when you log in.' : 'Not registered to start after a restart.';
  deps.say(pid !== undefined ? `The runner is running, process ${String(pid)}. ${after} Log: ${runner.logFile}` : `The runner is not running. ${after} Run setup again to start it.`);
  for (const node of deps.storedNodes?.() ?? []) {
    if (!existsSync(node)) deps.say(`The runner was set up with Node at ${node}, which isn’t there any more (a version manager such as nvm may have removed it), so it can’t start again. Copy the setup command from Hoʻike and run it again with the Node you have now.`);
  }
  const claims = readClaims(dir);
  const now = deps.now?.() ?? Date.now();
  for (const { place, record } of chosen) {
    if (record.app === undefined) { deps.say(`  ${record.productName} (${record.product}): on a public address, no runner needed.`); continue; }
    const where = `${record.hoike}, testing ${record.app}`;
    if (record.paused === true) { deps.say(`  ${record.productName} (${record.product}): ${where}. Not served now (hoike-runner stop --product ${record.product}); run setup in ${record.folder} to serve it again.`); continue; }
    const last = claims[place.name];
    deps.say(`  ${record.productName} (${record.product}): ${where}. ${last !== undefined ? `Last asked for work ${ago(last, now)}.` : 'Hasn’t asked for work yet.'}`);
  }
  deps.say(autoUpdateOn(dir) ? 'Auto-update: on.' : 'Auto-update: off.');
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
