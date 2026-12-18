#!/usr/bin/env node
import { execFileSync, spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { platform, arch, homedir, hostname } from 'node:os';
import { fileURLToPath } from 'node:url';
import { RunnerClient, KeyRefused } from '../serve/client.js';
import { ConfigError, readServeConfig } from '../serve/config.js';
import { makeExecutor } from '../serve/execute.js';
import { DEFAULT_RUNNER_SETTINGS } from '../contract/safety.js';
import { loadSettings, settingsPathOf } from '../local/settings.js';
import { hostPortsOf, inContainer, startHostForwarder, type HostAccess } from '../net/host-forwarder.js';
import { askHidden, askShown, dropRetiredSessions, runSecretsCommand, warnMissingSecrets } from '../secrets/command.js';
import { savedSessionsOf } from '../secrets/saved-sessions.js';
import { liveSecrets } from '../secrets/live.js';
import { CUSTOMER_KINDS, serve } from '../serve/serve.js';
import { startRunner } from '../start/start.js';
import { installApp, launchOf } from '../setup/app.js';
import { claudeCode } from '../setup/claude.js';
import { allProducts, configDirOf, readKeyFile } from '../setup/files.js';
import type { SignInNeed } from '../contract/index.js';
import { runnerProcesses } from '../setup/process.js';
import { launchdServices, runCommand, SERVICE_MARK, serviceRunners, systemdServices, type Exec } from '../setup/service.js';
import { runSetup, runStatus, runStop } from '../setup/setup.js';
import { runUninstall } from '../setup/uninstall.js';

// hoike-runner setup   on your own computer, in your project: signs in through the browser, keeps the key, starts the runner in the background, adds Hoʻike to Claude Code
// hoike-runner stop | status   the runner setup started
// hoike-runner uninstall [--everything] [--keep-secrets] [--yes]   takes off this computer what setup put on it
// hoike-runner start   on your own computer, next to your app: checks Chrome, agent-browser and the app, then serves
// hoike-runner secrets set <name> [--site <origin>]... | unset <name> | list | clear-sessions   a test password typed at a prompt that doesn't show it, kept in the computer's secure
//                                          store (Keychain, Credential Manager, Secret Service) or else <config>/hoike-runner/secrets.json (mode 600); --site lets it be typed on a
//                                          site besides the app's own (an identity provider), after a y at the terminal; list says names, holders and sites only; clear-sessions deletes saved sign-ins
// hoike-runner serve   long-polls Hoʻike for jobs and runs them (the hosted runner's container and a customer's)
// hoike-runner mcp     Claude's tools on this machine, over stdio, with files in .hoike/ and no Hoʻike account
// In a container, an app on the computer around it is opened as http://localhost:<port>: list the ports in HOIKE_HOST_PORTS (default 3000).
// Test passwords are read by name from HOIKE_SECRETS_FILE (a mounted file) or HOIKE_SECRET_<NAME>; only their names are ever said.
// A key is read from HOIKE_RUNNER_KEY_FILE (a mounted file) or HOIKE_RUNNER_KEY, and is never printed.

// The bundle a customer installs has its version written in (`scripts/bundle.mjs`); from source it is read from package.json.
declare const HOIKE_RUNNER_VERSION: string | undefined;
const VERSION = ((): string => {
  if (typeof HOIKE_RUNNER_VERSION === 'string') return HOIKE_RUNNER_VERSION;
  try {
    return (JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as { version?: string }).version ?? '0.0.0';
  } catch {
    return '0.0.0';
  }
})();

const log = (line: string): void => { process.stderr.write(`${new Date().toISOString()} ${line}\n`); };

async function main(argv: string[]): Promise<number> {
  const [command] = argv;
  if (command === 'setup' || command === 'stop' || command === 'status' || command === 'uninstall') return runSetupCommand(command, argv.slice(1));
  if (command === 'start') return runStart(argv.slice(1));
  if (command === 'secrets') return runSecrets(argv.slice(1));
  if (command === 'serve') return runServe();
  // Only this command needs the MCP server's library: it is read when it is used.
  if (command === 'mcp') return (await import('../local/run.js')).runMcp(argv.slice(1), VERSION, log);
  process.stderr.write('usage: hoike-runner setup [--hoike <address>] [--product <key>] [--agent-only | --runner-only] [--no-launch] | stop | status | uninstall [--everything] [--keep-secrets] [--yes] | start --hoike <address> --app <address> | secrets set <name> [--site <origin>] | secrets unset <name> | secrets list | secrets clear-sessions | serve | mcp [--dir <folder>]\n'
    + '\n  uninstall                removes the runner from this computer (services, keys, settings, saved sessions, secrets), to move it elsewhere.\n'
    + '                           Hoʻike keeps your product and results. Claude Code is left as it is.\n'
    + '  uninstall --everything   also removes Claude Code’s hoike entry for this folder, revokes its token and deletes ./.hoike/, to start over.\n');
  return command === undefined || command === '--help' || command === '-h' ? 0 : 2;
}

/** npm, given longer than the other commands: it copies the runner into its own folder. */
const npmCommand: Exec = (command, args) => {
  try {
    return { code: 0, out: execFileSync(command, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 300_000 }) };
  } catch (err) {
    const e = err as { status?: number | null; stderr?: string; message: string };
    return { code: e.status ?? 1, out: e.stderr?.trim() || e.message };
  }
};

async function runSetupCommand(command: 'setup' | 'stop' | 'status' | 'uninstall', argv: string[]): Promise<number> {
  const say = (line: string): void => { process.stderr.write(`${line}\n`); };
  const env = process.env;
  const home = homedir();
  const script = fileURLToPath(import.meta.url);
  const cwd = configDirOf(env, home);
  const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
  const managerDeps = { home, env, exec: runCommand, sleep };
  const manager = process.platform === 'darwin' ? launchdServices({ ...managerDeps, uid: process.getuid!() })
    : process.platform === 'linux' ? systemdServices(managerDeps)
      : undefined;
  const launch = (): { script: string; env: NodeJS.ProcessEnv } => launchOf({ env, home, script });
  const detached = runnerProcesses({ script, env, cwd, launch });
  if (command === 'uninstall') {
    return runUninstall({
      argv, env, cwd: process.cwd(), home, say, fetch, services: manager, detached, claude: claudeCode(env, home),
      interactive: process.stdin.isTTY === true, confirm: (prompt) => askShown(prompt),
    });
  }
  const runners = serviceRunners({ manager, detached, script, node: process.execPath, env, cwd, say, sleep, launch });
  if (command === 'stop') return runStop({ argv, env, home, say, runners });
  if (command === 'status') return runStatus({ argv, env, home, say, runners });
  return runSetup({
    argv, env, cwd: process.cwd(), home, hostname: hostname(), say, fetch, runners, claude: claudeCode(env, home),
    sleep, now: () => Date.now(),
    install: () => installApp({ home, env, script, node: process.execPath, exec: npmCommand }),
    openBrowser: (url) => {
      const opener = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? undefined : 'xdg-open';
      if (opener === undefined) return;
      try {
        const child = spawn(opener, [url], { detached: true, stdio: 'ignore' });
        child.on('error', () => undefined);
        child.unref();
      } catch { /* the address is printed too */ }
    },
  });
}

async function runSecrets(argv: string[]): Promise<number> {
  const env = process.env;
  const say = (line: string): void => { process.stderr.write(`${line}\n`); };
  // What the roles need is asked of each Hoʻike that setup signed this computer in to, with the key it keeps.
  const needs = async (): Promise<SignInNeed[]> => {
    const all = await Promise.all(allProducts(configDirOf(env, homedir())).map(async ({ place, record }) => {
      const key = readKeyFile(place.keyFile);
      return key.ok ? new RunnerClient({ baseUrl: record.hoike, key: key.key }).signInNames().catch((): SignInNeed[] => []) : [];
    }));
    return all.flat();
  };
  // The app's own address, for each product this computer runs a runner for.
  const apps = (): string[] => allProducts(configDirOf(env, homedir())).flatMap(({ record }) => record.app ?? []);
  // The products it was set up for: a secret set now is for those.
  const products = (): Array<{ key: string; id?: string }> => allProducts(configDirOf(env, homedir())).map(({ record }) => ({ key: record.product, ...(record.productId !== undefined ? { id: record.productId } : {}) }));
  return runSecretsCommand(argv, { env: { HOME: homedir(), ...env }, say, interactive: process.stdin.isTTY === true, ask: (prompt) => askHidden(prompt), confirm: (prompt) => askShown(prompt), needs, apps, products });
}

async function runStart(argv: string[]): Promise<number> {
  const abort = new AbortController();
  for (const sig of ['SIGTERM', 'SIGINT'] as const) process.once(sig, () => { abort.abort(); });
  // Plain lines, no timestamps: a person is reading them as they appear.
  const say = (line: string): void => { process.stderr.write(`${line}\n`); };
  // Read before the start takes things out of the environment.
  const asService = process.env[SERVICE_MARK] !== undefined;
  const code = await startRunner({ argv, env: process.env, version: VERSION, nodeVersion: process.versions.node, log: say, signal: abort.signal });
  // A refused key or something to fix (77, 78) is for a person: starting again every minute would not help.
  return asService && (code === 77 || code === 78) ? 0 : code;
}

async function runServe(): Promise<number> {
  let config;
  try {
    config = readServeConfig(process.env);
  } catch (err) {
    log(err instanceof ConfigError ? err.message : 'The runner could not read its settings.');
    return 78;
  }
  // What only a customer's runner has: its own settings, named secrets, and the way to apps on the computer around its container. Hoʻike's own runner is given none of them: a test sign-in comes with the lease of the job that needs it.
  let settings = DEFAULT_RUNNER_SETTINGS;
  let secrets;
  let hostAccess: HostAccess | undefined;
  if (config.keyType === 'customer') {
    try {
      const loaded = loadSettings(settingsPathOf(process.env));
      if (loaded.problem !== undefined) throw new Error(loaded.problem); // it may name hosts that must stay refused
      settings = loaded.settings;
      secrets = liveSecrets(process.env, log);
      if (inContainer(process.env)) hostAccess = await startHostForwarder({ ports: hostPortsOf(process.env), log });
    } catch (err) {
      log(err instanceof Error ? err.message : 'The runner could not read its settings.');
      return 78;
    }
    if (secrets.names().length > 0) log(`secrets by name: ${secrets.names().join(', ')}`);
    if (hostAccess !== undefined) log(`localhost ports passed on to this computer: ${[...hostAccess.ports].join(', ')}`);
  }
  const abort = new AbortController();
  for (const sig of ['SIGTERM', 'SIGINT'] as const) process.once(sig, () => { log(`${sig}: stopping`); abort.abort(); });
  log(`hoike-runner ${VERSION} serving ${config.url} as a ${config.keyType} runner`);
  const client = new RunnerClient({ baseUrl: config.url, key: config.key, behindProxy: config.egressProxy !== undefined, ...(config.egressProxy !== undefined ? { egressProxy: config.egressProxy } : {}) });
  // A customer's runner signs in once per role and site, and keeps the session beside its secrets (PW1).
  const savedSessions = config.keyType === 'customer' ? savedSessionsOf({ HOME: homedir(), ...process.env }) : undefined;
  if (secrets !== undefined) dropRetiredSessions(savedSessions, await warnMissingSecrets(client, secrets, log), log);
  try {
    await serve({
      hoikeUrl: config.url,
      client,
      config, version: VERSION, platform: `${platform()}-${arch()}`, kinds: config.keyType === 'customer' ? CUSTOMER_KINDS : ['journey', 'sweep', 'sign_in_check', 'session'],
      execute: makeExecutor({ keyType: config.keyType, version: VERSION, settings, maxSessions: config.concurrency, ...(secrets !== undefined ? { secrets } : {}), ...(savedSessions !== undefined ? { savedSessions } : {}), ...(hostAccess !== undefined ? { hostAccess } : {}) }), signal: abort.signal, log,
    });
    return 0;
  } catch (err) {
    if (err instanceof KeyRefused) { log('Hoʻike refused this runner’s key. Make a new one and start the runner again.'); return 77; }
    log(`stopped: ${err instanceof Error ? err.message : 'error'}`);
    return 1;
  } finally {
    await hostAccess?.close();
  }
}

main(process.argv.slice(2)).then((code) => { process.exitCode = code; }, (err: unknown) => { log(`stopped: ${err instanceof Error ? err.name : 'error'}`); process.exitCode = 1; });
