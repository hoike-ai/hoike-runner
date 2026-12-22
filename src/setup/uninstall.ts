import { existsSync, lstatSync, readdirSync, readFileSync, rmdirSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { STORE_NAMES, storeOf } from '../secrets/secure-store.js';
import { isStored, parseSecretsFile, type StoredSecret } from '../secrets/store.js';
import { RunnerClient } from '../serve/client.js';
import { RUNNER_PACKAGE, runnerSetupCommand } from '../start/command.js';
import { commitOf } from '../update/release.js';
import { installedParts } from './app.js';
import { configuredToken, type ClaudeRemoval } from './claude.js';
import { plain } from './device.js';
import { allProducts, configDirOf, readKeyFile, removeProduct, type ProductRecord } from './files.js';
import { runningFrom, stopFrom, type Runner } from './process.js';
import type { ServiceManager } from './service.js';
import { DEFAULT_HOIKE, reloadRunner } from './setup.js';
import { heldJobs } from '../start/requests.js';

// hoike-runner uninstall [--everything] [--keep-secrets] [--yes]
// Takes off this computer what setup put on it, and says each thing it removed. Hoʻike keeps the product, environments, journeys and results.
// --product <key> takes away that product alone: the runner goes on for the others.
// --everything also removes Claude Code's Hoʻike entry for this folder (and revokes its token) and ./.hoike/, to start again from nothing.

export interface UninstallDeps {
  argv: readonly string[];
  env: NodeJS.ProcessEnv;
  cwd: string;
  home: string;
  say: (line: string) => void;
  /** Whether a person is at the terminal to answer. */
  interactive: boolean;
  confirm: (prompt: string) => Promise<string | undefined>;
  fetch: typeof fetch;
  /** Absent where there is no kind of service to register (Windows). */
  services: ServiceManager | undefined;
  /** The one runner, for `--product`: asked to serve the others without that product, or stopped when it served nothing else. */
  runner?: Runner;
  claude: ClaudeRemoval;
  /** This runner's version, said when it asks Hoʻike which release is current. */
  version: string;
  /** A seam for tests. */
  sleep?: (ms: number) => Promise<void>;
}

const USAGE = 'Usage: hoike-runner uninstall [--everything] [--keep-secrets] [--yes] | uninstall --product <product key> [--yes]';
const LOOPBACK = /^(localhost|.*\.localhost|127(\.\d{1,3}){3}|\[::1\])$/;

/** Hoʻike's address, if a key or token may be sent to it: https, or http on this computer. */
function safeOrigin(address: string): string | undefined {
  try {
    const u = new URL(address);
    return u.protocol === 'https:' || (u.protocol === 'http:' && LOOPBACK.test(u.hostname)) ? u.origin : undefined;
  } catch {
    return undefined;
  }
}

/** 'gone': Hoʻike had nothing active by it. 'unreached': it may still be active. */
async function revoke(fetchFn: typeof fetch, origin: string, credential: string): Promise<'revoked' | 'gone' | 'unreached'> {
  try {
    const res = await fetchFn(new URL('/device/revoke', origin), {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(15_000), headers: { authorization: `Bearer ${credential}`, accept: 'application/json' },
    });
    const revoked = res.status === 200 ? ((await res.json()) as { revoked?: unknown }).revoked : undefined;
    return revoked === true ? 'revoked' : revoked === false ? 'gone' : 'unreached';
  } catch {
    return 'unreached';
  }
}

const names = (dir: string): string[] => {
  try { return readdirSync(dir).sort(); } catch { return []; }
};
const there = (path: string): boolean => {
  try { lstatSync(path); return true; } catch { return false; }
};

/** One thing to take away. `what` is for the list shown first; `run` does it and says what happened, false when it could not. */
interface Step { what: string; run: () => Promise<boolean> | boolean }

/** Resolves to the exit code: 0 done, 1 refused or something was left behind, 2 not understood. */
export async function runUninstall(deps: UninstallDeps): Promise<number> {
  const { say } = deps;
  // --product <key>: that product alone (`uninstallProduct`).
  const at = deps.argv.findIndex((a) => /^--product(=|$)/.test(a));
  if (at >= 0) {
    const m = /^--product(?:=(.+))?$/.exec(deps.argv[at]!);
    const product = m?.[1] ?? deps.argv[at + 1];
    const rest = deps.argv.filter((_a, i) => i !== at && !(m?.[1] === undefined && i === at + 1));
    if (m === null || product === undefined || rest.some((a) => a !== '--yes')) { say(USAGE); return 2; }
    return uninstallProduct(deps, product, rest.includes('--yes'));
  }
  const flags = new Set(deps.argv);
  if (deps.argv.some((a) => a !== '--everything' && a !== '--keep-secrets' && a !== '--yes')) { say(USAGE); return 2; }
  const everything = flags.has('--everything');
  const keepSecrets = flags.has('--keep-secrets');
  const dir = configDirOf(deps.env, deps.home);
  const records = new Map<string, ProductRecord>(allProducts(dir).map((p) => [p.place.name, p.record]));

  const steps: Step[] = [...runnerSteps(deps, dir), ...keySteps(deps, dir, records)];
  if (!keepSecrets) steps.push(...secretSteps(deps, dir));
  steps.push(...fileSteps(deps, dir), ...appSteps(deps));
  if (everything) steps.push(...claudeSteps(deps), ...localSteps(deps));

  if (steps.length === 0) {
    say('Nothing to remove.');
    if (keepSecrets && there(join(dir, 'secrets.json'))) say(`Kept the secrets file (--keep-secrets): ${join(dir, 'secrets.json')}`);
    return 0;
  }

  if (!flags.has('--yes')) {
    say('This will remove:');
    for (const s of steps) say(`  ${s.what}`);
    if (keepSecrets) say('It keeps the secrets file and the passwords in the secure store (--keep-secrets).');
    if (!deps.interactive) { say('Nothing was removed: there is no terminal to ask at. Run it with --yes to remove these.'); return 1; }
    const answer = (await deps.confirm('Remove all of this? [y/N] '))?.trim().toLowerCase();
    if (answer !== 'y' && answer !== 'yes') { say('Nothing was removed.'); return 1; }
  }

  // Asked now, while the key still works.
  const hoike = [...records.values()].map((r) => safeOrigin(r.hoike)).find((o) => o !== undefined) ?? DEFAULT_HOIKE;
  const current = await currentPackage(deps, dir, records, hoike);

  let ok = true;
  for (const s of steps) ok = (await s.run()) && ok;
  // Only what setup and the runner put there was taken: anything else keeps the folder.
  const keys = join(dir, 'keys');
  if (there(keys) && names(keys).length === 0) rmdirSync(keys);
  const left = names(dir);
  if (there(dir) && left.length === 0) rmdirSync(dir);
  else if (left.length > 0) say(`Left in ${dir}: ${left.join(', ')}`);

  if (keepSecrets) say('Kept the secrets file and the passwords in the secure store (--keep-secrets).');
  if (!everything) say('Claude Code was left as it is.');
  say('');
  const toDo = everything ? 'To set up again' : 'To set up the runner on another computer';
  if (current !== undefined) {
    say(everything ? `${toDo}:` : `${toDo}, run this there, in your project’s folder:`);
    say(setupCommand([...records.values()], hoike, current, !everything));
  } else {
    say(`${toDo}, copy the current setup command in Hoʻike, under Settings › Runners, at ${hoike}`);
    if (!everything) say('Add --runner-only to it to set up the runner alone, leaving Claude Code as it is.');
  }
  if (everything) say('Your product, journeys and results are still in Hoʻike. An admin can delete the product in Settings, General.');
  return ok ? 0 : 1;
}

/**
 * `uninstall --product <key>`: the runner stops serving that product, and its key is revoked and deleted. The runner goes on for the others (started again without it); with
 * none left it is stopped and its service taken away. Secrets, saved sessions, the installed copy and Claude Code are left: other products may use them.
 */
async function uninstallProduct(deps: UninstallDeps, product: string, yes: boolean): Promise<number> {
  const { say } = deps;
  const dir = configDirOf(deps.env, deps.home);
  const chosen = allProducts(dir).filter((p) => p.record.product === product);
  if (chosen.length === 0) { say(`This computer isn’t set up for ${product}. Nothing was removed.`); return 0; }
  // What the runner goes on serving: set up for an app here, and not stopped with --product.
  const left = allProducts(dir).filter((p) => p.record.product !== product && p.record.app !== undefined && p.record.paused !== true);
  const configSteps = chosen.map(({ place, record }): Step => ({
    what: `${plain(record.productName)} (${record.product}) from the runner’s config`,
    run: () => { removeProduct(place); say(`Took ${plain(record.productName)} out of the runner’s config`); return true; },
  }));
  const keys = keySteps(deps, dir, new Map(chosen.map((p) => [p.place.name, p.record])), new Set(chosen.map((p) => `${p.place.name}.key`)));
  if (!yes) {
    say('This will remove:');
    for (const s of [...configSteps, ...keys]) say(`  ${s.what}`);
    say(left.length > 0 ? `The runner goes on for ${left.map((p) => plain(p.record.productName)).join(', ')}.` : 'It is the only product the runner serves, so the runner stops and its service is taken away.');
    if (!deps.interactive) { say('Nothing was removed: there is no terminal to ask at. Run it with --yes to remove these.'); return 1; }
    const answer = (await deps.confirm('Remove it? [y/N] '))?.trim().toLowerCase();
    if (answer !== 'y' && answer !== 'yes') { say('Nothing was removed.'); return 1; }
  }
  let ok = true;
  for (const s of configSteps) ok = (await s.run()) && ok;
  const runner = deps.runner;
  if (runner !== undefined) {
    if (left.length === 0) {
      if (await runner.stop()) say('Stopped the runner and took its service away: it served no other product.');
    } else {
      // The runner serves the others without it, and the job it holds for it finishes, with its key, before the key is revoked.
      const done = await reloadRunner(runner, say);
      if (done.ok && done.asked) await jobsOver(deps, dir, product);
      say(done.ok ? `The runner goes on for ${left.map((p) => plain(p.record.productName)).join(', ')}.` : `The runner didn’t start again for the others. It said: ${done.said}`);
      ok = done.ok && ok;
    }
  }
  for (const s of keys) ok = (await s.run()) && ok;
  return ok ? 0 : 1;
}

/** How long `uninstall --product` waits for the product's last job before it revokes the key all the same. */
const JOB_WAIT_MS = 15 * 60_000;

/** Waits until the runner holds no job of `product` (it says which it holds: `start/requests.ts`), at most `JOB_WAIT_MS`. */
async function jobsOver(deps: UninstallDeps, dir: string, product: string): Promise<void> {
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const its = (): number => heldJobs(dir).filter((h) => h.product === product || h.product.startsWith(`${product}@`)).length;
  let said = false;
  for (let waited = 0; its() > 0 && waited < JOB_WAIT_MS; waited += 2_000) {
    if (!said) { deps.say(`Waiting for the job the runner is running for ${product} to finish before its key is revoked…`); said = true; }
    await sleep(2_000);
  }
}

/**
 * The package of the release `hoike` runs now, asked with a key this computer keeps for it. Undefined when it can't be had: then no command is printed, never one naming a
 * release this runner only remembers. What comes back goes into a line a person pastes into a terminal, so only the public repository's tarball of one commit is taken.
 */
async function currentPackage(deps: UninstallDeps, dir: string, records: Map<string, ProductRecord>, hoike: string): Promise<string | undefined> {
  for (const [name, record] of records) {
    if (safeOrigin(record.hoike) !== hoike) continue;
    const key = readKeyFile(join(dir, 'keys', `${name}.key`));
    if (!key.ok) continue;
    try {
      // No `source` in the question: Hoʻike then names its current release even when this runner is that release.
      const got = (await new RunnerClient({ baseUrl: hoike, key: key.key, fetch: deps.fetch }).release({ version: deps.version }, AbortSignal.timeout(15_000))).update?.package;
      if (got !== undefined && commitOf(got) !== undefined) return got;
    } catch { /* another product's key may be answered */ }
  }
  return undefined;
}

/** The command for the product this computer was set up for; without a single one, setup asks which at the sign-in. */
function setupCommand(records: ProductRecord[], hoike: string, runnerPackage: string, runnerOnly: boolean): string {
  const products = [...new Set(records.map((r) => r.product))];
  const one = products.length === 1 && /^[A-Za-z0-9][A-Za-z0-9_-]{0,99}$/.test(products[0]!) ? products[0] : undefined;
  // The function writes `RUNNER_PACKAGE`, which in a released runner names the release before it: the current one goes in its place.
  let command = runnerSetupCommand({ hoikeUrl: hoike, product: one ?? 'none' }).replace(RUNNER_PACKAGE, () => runnerPackage);
  if (one === undefined) command = command.split('\n').slice(0, -1).join('\n').replace(/ \\$/, '');
  return runnerOnly ? `${command} \\\n  --runner-only` : command;
}

/** Every service there is a file for (the runner's, and any from before one runner served every product), and every runner with a pidfile, stopped. */
function runnerSteps(deps: UninstallDeps, dir: string): Step[] {
  const { say, services } = deps;
  const installed: Step[] = (services?.installed() ?? []).map(({ id, file }) => ({
    what: `the runner service ${file}`,
    run: async () => {
      // Without the service manager (an SSH login, say) the file goes, but what it already started can't be reached.
      const reached = services!.available();
      await services!.uninstall(id);
      const still = services!.pid(id);
      if (!reached || still !== undefined) {
        say(`Removed the service file ${file}, but the service manager couldn’t be asked to stop it: the runner may run until you log out or restart.`);
        return false;
      }
      say(`Stopped and removed the runner service ${file}`);
      return true;
    },
  }));
  const background: Step[] = names(join(dir, 'run')).filter((n) => n.endsWith('.pid')).flatMap((n) => {
    const pidFile = join(dir, 'run', n);
    const pid = runningFrom(pidFile);
    return pid === undefined ? [] : [{
      what: `the runner running in the background (process ${String(pid)})`,
      run: async () => {
        if (await stopFrom(pidFile)) say(`Stopped the runner running in the background (process ${String(pid)})`);
        return true;
      },
    }];
  });
  return [...installed, ...background];
}

/** Each runner key (or those named in `only`): revoked in Hoʻike when it can be reached, and deleted here either way. */
function keySteps(deps: UninstallDeps, dir: string, records: Map<string, ProductRecord>, only?: Set<string>): Step[] {
  const { say } = deps;
  return names(join(dir, 'keys')).filter((n) => only === undefined || only.has(n)).map((n) => {
    const file = join(dir, 'keys', n);
    const record = records.get(n.replace(/\.key$/, ''));
    const of = record !== undefined ? plain(record.productName) : n.replace(/\.key$/, '');
    return {
      what: `the runner key for ${of} (revoked in Hoʻike, then deleted here)`,
      run: async () => {
        let key: string | undefined;
        try {
          const text = lstatSync(file).isFile() ? readFileSync(file, 'utf8').trim() : '';
          key = /^hoike_rnk_[A-Za-z0-9_-]{10,}$/.test(text) ? text : undefined;
        } catch { /* deleted below all the same */ }
        const origin = record !== undefined ? safeOrigin(record.hoike) : undefined;
        const got = key !== undefined && origin !== undefined ? await revoke(deps.fetch, origin, key) : undefined;
        rmSync(file, { recursive: true, force: true });
        if (got === 'revoked') say(`Revoked and deleted the runner key for ${of}`);
        else if (got === 'gone') say(`Deleted the runner key for ${of} (Hoʻike had already revoked it, or no longer knows it)`);
        else {
          say(`Deleted the runner key for ${of} from this computer, but it is still active: Hoʻike ${got === 'unreached' ? 'couldn’t be reached to revoke it' : 'wasn’t asked to revoke it'}. Revoke it in ${origin ?? 'Hoʻike'}, Settings → Runners.`);
        }
        return true;
      },
    };
  });
}

/** The secrets file in the config folder, and the values it says the computer's secure store holds. */
function secretSteps(deps: UninstallDeps, dir: string): Step[] {
  const { say } = deps;
  const file = join(dir, 'secrets.json');
  const named = deps.env['HOIKE_SECRETS_FILE']?.trim();
  const note: Step[] = named !== undefined && named !== '' && resolve(deps.cwd, named) !== file && existsSync(resolve(deps.cwd, named))
    ? [{ what: `nothing of ${named}: HOIKE_SECRETS_FILE names it, so it is yours to delete`, run: () => { say(`Left ${named} (HOIKE_SECRETS_FILE names it)`); return true; } }]
    : [];
  if (!there(file)) return note;
  let stored: Array<[string, StoredSecret]> = [];
  let readable = true;
  try {
    stored = Object.entries(parseSecretsFile(readFileSync(file, 'utf8'), file)).flatMap(([name, e]) => (isStored(e) ? [[name, e] as [string, StoredSecret]] : []));
  } catch {
    readable = false;
  }
  let kept = false;
  const items: Step[] = stored.map(([name, e]) => ({
    what: `the password ${name} in ${STORE_NAMES[e.store]}`,
    run: () => {
      try {
        const store = storeOf(e.store, { HOME: deps.home, ...deps.env });
        if (store === undefined) throw new Error('unreachable');
        store.delete(name);
        say(`Deleted the password ${name} from ${STORE_NAMES[e.store]}`);
        return true;
      } catch {
        kept = true;
        say(`Couldn’t delete the password ${name} from ${STORE_NAMES[e.store]} (service hoike-runner). Unlock it and run this again, or delete it there.`);
        return false;
      }
    },
  }));
  return [...note, ...items, {
    what: `the secrets file ${file}`,
    run: () => {
      // It is the only list of what the store still holds: kept until those are gone.
      if (kept) { say(`Kept the secrets file ${file}, which lists what is still in the secure store`); return false; }
      rmSync(file, { force: true });
      say(`Deleted the secrets file ${file}`);
      if (!readable) say('It couldn’t be read, so check your secure store for passwords under the service hoike-runner.');
      return readable;
    },
  }];
}

/** Settings, saved sessions and what setup learned. */
function fileSteps(deps: UninstallDeps, dir: string): Step[] {
  const parts: Array<[string, string]> = [
    ['settings.json', 'the settings'], ['sessions', 'the saved sign-in sessions'], ['runner.json', 'the runner’s config: which products it serves'],
    ['products', 'the record of which products were set up'], ['update.lock', 'the update lock'], ['installs.json', 'the record of runner releases tried here'],
    ['agents.json', 'the record of which folders Claude Code was set up in'], ['run', 'the process id files'], ['logs', 'the runner logs'],
  ];
  return parts.flatMap(([name, what]) => {
    const path = join(dir, name);
    if (!there(path)) return [];
    return [{ what: `${what} (${path})`, run: () => { rmSync(path, { recursive: true, force: true }); deps.say(`Deleted ${what} (${path})`); return true; } }];
  });
}

/** The copy of the runner setup installed, and the `hoike-runner` command that runs it. */
function appSteps(deps: UninstallDeps): Step[] {
  const { commands, folders } = installedParts(deps.env, deps.home);
  const gone = (path: string, what: string): Step => ({ what: `${what} (${path})`, run: () => { rmSync(path, { recursive: true, force: true }); deps.say(`Deleted ${what} (${path})`); return true; } });
  return [...commands.map((c) => gone(c, 'the hoike-runner command')), ...folders.map((f) => gone(f, 'the installed runner'))];
}

/** This folder's Hoʻike entry in Claude Code, and the access token in it. */
function claudeSteps(deps: UninstallDeps): Step[] {
  const { say, claude, cwd } = deps;
  const bin = claude.find();
  const entry = bin !== undefined ? claude.localEntry(bin, cwd) : undefined;
  const held = configuredToken(deps.env, deps.home, cwd);
  const origin = held !== undefined ? safeOrigin(held.url) : undefined;
  const steps: Step[] = [];
  if (held !== undefined) {
    steps.push({
      what: 'the access token Claude Code holds for Hoʻike (revoked in Hoʻike)',
      run: async () => {
        const got = origin !== undefined ? await revoke(deps.fetch, origin, held.token) : 'unreached';
        if (got === 'revoked') say('Revoked Claude Code’s access token');
        else if (got === 'gone') say(`Claude Code’s access token was not one of setup’s still active. If it is listed in ${origin!}, Settings → Access tokens, revoke it there.`);
        else say(`Claude Code’s access token is still active: Hoʻike couldn’t be reached to revoke it. Revoke it in ${origin ?? 'Hoʻike'}, Settings → Access tokens.`);
        return true;
      },
    });
  }
  if (entry !== undefined) {
    steps.push({
      what: `Claude Code’s hoike entry for ${cwd}`,
      run: () => {
        const done = claude.removeMcp(bin!, cwd);
        say(done.ok ? `Removed Claude Code’s hoike entry for ${cwd}` : `Claude Code didn’t remove its hoike entry: ${plain(done.said)}`);
        return done.ok;
      },
    });
  } else if (held !== undefined && bin === undefined) {
    steps.push({ what: 'nothing of Claude Code’s settings: claude isn’t on PATH', run: () => { say(`Left Claude Code’s hoike entry for ${cwd}: claude isn’t on PATH. Remove it with: claude mcp remove hoike --scope local`); return false; } });
  }
  return steps;
}

function localSteps(deps: UninstallDeps): Step[] {
  const path = join(deps.cwd, '.hoike');
  if (!there(path)) return [];
  return [{ what: `${path}, with any journeys saved in it`, run: () => { rmSync(path, { recursive: true, force: true }); deps.say(`Deleted ${path}`); return true; } }];
}
