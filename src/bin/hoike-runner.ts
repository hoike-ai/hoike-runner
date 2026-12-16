#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { platform, arch, homedir, hostname } from 'node:os';
import { fileURLToPath } from 'node:url';
import { RunnerClient, KeyRefused } from '../serve/client.js';
import { ConfigError, readServeConfig } from '../serve/config.js';
import { makeExecutor } from '../serve/execute.js';
import { DEFAULT_RUNNER_SETTINGS } from '../contract/safety.js';
import { loadSettings, settingsPathOf } from '../local/settings.js';
import { hostPortsOf, inContainer, startHostForwarder, type HostAccess } from '../net/host-forwarder.js';
import { loadSecrets } from '../secrets/store.js';
import { CUSTOMER_KINDS, serve } from '../serve/serve.js';
import { startRunner } from '../start/start.js';
import { claudeCode } from '../setup/claude.js';
import { configDirOf } from '../setup/files.js';
import { runnerProcesses } from '../setup/process.js';
import { runSetup, runStatus, runStop } from '../setup/setup.js';

// hoike-runner setup   on your own computer, in your project: signs in through the browser, keeps the key, starts the runner in the background, adds Hoʻike to Claude Code
// hoike-runner stop | status   the runner setup started
// hoike-runner start   on your own computer, next to your app: checks Chrome, agent-browser and the app, then serves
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
  if (command === 'setup' || command === 'stop' || command === 'status') return runSetupCommand(command, argv.slice(1));
  if (command === 'start') return runStart(argv.slice(1));
  if (command === 'serve') return runServe();
  // Only this command needs the MCP server's library: it is read when it is used.
  if (command === 'mcp') return (await import('../local/run.js')).runMcp(argv.slice(1), VERSION, log);
  process.stderr.write('usage: hoike-runner setup [--hoike <address>] [--product <key>] [--no-launch] | stop | status | start --hoike <address> --app <address> | serve | mcp [--dir <folder>]\n');
  return command === undefined || command === '--help' || command === '-h' ? 0 : 2;
}

async function runSetupCommand(command: 'setup' | 'stop' | 'status', argv: string[]): Promise<number> {
  const say = (line: string): void => { process.stderr.write(`${line}\n`); };
  const env = process.env;
  const home = homedir();
  const runners = runnerProcesses({ script: fileURLToPath(import.meta.url), env, cwd: configDirOf(env, home) });
  if (command === 'stop') return runStop({ argv, env, home, say, runners });
  if (command === 'status') return runStatus({ argv, env, home, say, runners });
  return runSetup({
    argv, env, cwd: process.cwd(), home, hostname: hostname(), say, fetch, runners, claude: claudeCode(env, home),
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)), now: () => Date.now(),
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

async function runStart(argv: string[]): Promise<number> {
  const abort = new AbortController();
  for (const sig of ['SIGTERM', 'SIGINT'] as const) process.once(sig, () => { abort.abort(); });
  // Plain lines, no timestamps: a person is reading them as they appear.
  const say = (line: string): void => { process.stderr.write(`${line}\n`); };
  return startRunner({ argv, env: process.env, version: VERSION, nodeVersion: process.versions.node, log: say, signal: abort.signal });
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
      secrets = loadSecrets(process.env);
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
  try {
    await serve({
      hoikeUrl: config.url,
      client: new RunnerClient({ baseUrl: config.url, key: config.key, behindProxy: config.egressProxy !== undefined, ...(config.egressProxy !== undefined ? { egressProxy: config.egressProxy } : {}) }),
      config, version: VERSION, platform: `${platform()}-${arch()}`, kinds: config.keyType === 'customer' ? CUSTOMER_KINDS : ['journey', 'sweep', 'sign_in_check', 'session'],
      execute: makeExecutor({ keyType: config.keyType, version: VERSION, settings, maxSessions: config.concurrency, ...(secrets !== undefined ? { secrets } : {}), ...(hostAccess !== undefined ? { hostAccess } : {}) }), signal: abort.signal, log,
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
