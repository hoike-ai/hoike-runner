import { platform, arch } from 'node:os';
import { loadSettings, settingsPathOf } from '../local/settings.js';
import { dropRetiredSessions, warnMissingSecrets } from '../secrets/command.js';
import { savedSessionsOf, type SavedSessions } from '../secrets/saved-sessions.js';
import { liveSecrets } from '../secrets/live.js';
import type { SecretStore } from '../secrets/store.js';
import { KeyRefused, RequestRefused, RunnerClient } from '../serve/client.js';
import { ConfigError } from '../serve/config.js';
import { makeExecutor } from '../serve/execute.js';
import { CUSTOMER_KINDS, serve, type ServeOptions } from '../serve/serve.js';
import { findAgentBrowser, findChrome, readStartOptions, thisMachine, waitForApp, type AppCheck, type Machine, type StartOptions } from './preflight.js';

// `hoike-runner start`: what a person runs on their own computer, next to their app. It checks what `serve` takes for granted (Chrome, agent-browser, an app that answers), says
// plainly what is wrong, and then serves as a customer's runner.

type Client = ServeOptions['client'] & { signInNames?: RunnerClient['signInNames'] };

export interface StartDeps {
  argv: readonly string[];
  /** Changed in place: the key is taken out, and Chrome's path put in for the browser. */
  env: NodeJS.ProcessEnv;
  version: string;
  nodeVersion: string;
  log: (line: string) => void;
  signal: AbortSignal;
  /** Seams for tests. */
  machine?: Machine;
  check?: (app: URL) => Promise<AppCheck>;
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  client?: (options: StartOptions) => Client;
  /** Where signed-in sessions are kept (PW1). Default: beside the secrets, from `env`. */
  savedSessions?: SavedSessions;
}

/** Runs until stopped. Resolves to the exit code: 0 stopped, 77 the key was refused, 78 something to fix first, 1 anything else. */
export async function startRunner(deps: StartDeps): Promise<number> {
  const { env, log } = deps;
  if (Number(deps.nodeVersion.split('.')[0]) < 22) {
    log(`The runner needs Node 22 or newer, and this is Node ${deps.nodeVersion}. Get it from https://nodejs.org/ and run this again.`);
    return 78;
  }
  let options: StartOptions;
  try {
    options = readStartOptions(deps.argv, env);
  } catch (err) {
    log(err instanceof ConfigError ? err.message : 'The runner could not read what it was given.');
    return 78;
  }
  // It is in `options` now. Nothing this process starts (agent-browser, Chrome) has any use for it.
  delete env['HOIKE_RUNNER_KEY'];
  delete env['HOIKE_RUNNER_KEY_FILE'];

  const loaded = loadSettings(settingsPathOf(env));
  if (loaded.problem !== undefined) { log(loaded.problem); return 78; }
  let secrets: SecretStore;
  try {
    secrets = liveSecrets(env, log);
  } catch (err) {
    log(err instanceof Error ? err.message : 'The runner could not read its secrets.');
    return 78;
  }

  const machine = deps.machine ?? thisMachine(env);
  const chrome = findChrome(machine);
  if (!chrome.ok) { log(chrome.problem); return 78; }
  env['CHROME_PATH'] = chrome.path;
  env['AGENT_BROWSER_EXECUTABLE_PATH'] = chrome.path;
  const agentBrowser = await findAgentBrowser(machine);
  if (!agentBrowser.ok) { log(agentBrowser.problem); return 78; }

  const { config, app } = options;
  const wait = (): Promise<boolean> => waitForApp(app, { signal: deps.signal, log, ...(deps.check ? { check: deps.check } : {}), ...(deps.sleep ? { sleep: deps.sleep } : {}) });

  const inner = deps.client?.(options) ?? new RunnerClient({ baseUrl: config.url, key: config.key, behindProxy: config.egressProxy !== undefined, ...(config.egressProxy !== undefined ? { egressProxy: config.egressProxy } : {}) });
  let connected = false;
  let refusal: string | undefined;
  const client: Client = {
    heartbeat: (jobs) => inner.heartbeat(jobs),
    events: (lease, events) => inner.events(lease, events),
    ...(inner.session ? { session: inner.session.bind(inner) } : {}),
    ...(inner.sendPicture ? { sendPicture: inner.sendPicture.bind(inner) } : {}),
    claim: async (req, signal) => {
      // Work waits in Hoʻike while the app is down, instead of being taken and failing here.
      if (!(await wait())) throw new Error('stopped');
      let answer;
      try {
        answer = await inner.claim(req, signal);
      } catch (err) {
        connected = false; // `serve` says why; "Connected" is said again when it is.
        throw err;
      }
      if (answer.status === 'refused') refusal = answer.code;
      else if (!connected) {
        log(`Connected to ${config.url}. Waiting for work; leave this window open. Press Ctrl+C to stop.`);
        connected = true;
      }
      return answer;
    },
  };

  log(`Hoʻike runner ${deps.version}. Testing ${app.origin} in ${chrome.path}.`);
  if (secrets.names().length > 0) log(`secrets by name: ${secrets.names().join(', ')}`);
  // It signs in once per role and site, and keeps the session beside its secrets (PW1).
  const savedSessions = deps.savedSessions ?? savedSessionsOf(env);
  dropRetiredSessions(savedSessions, await warnMissingSecrets({ ...(inner.signInNames !== undefined ? { signInNames: () => inner.signInNames!() } : {}) }, secrets, log), log);
  try {
    await serve({
      client, config, version: deps.version, platform: `${platform()}-${arch()}`, kinds: CUSTOMER_KINDS,
      execute: makeExecutor({ keyType: 'customer', version: deps.version, env, settings: loaded.settings, secrets, maxSessions: config.concurrency, ...(savedSessions !== undefined ? { savedSessions } : {}) }), signal: deps.signal, log, hoikeUrl: config.url,
      ...(deps.sleep ? { sleep: deps.sleep } : {}),
    });
    return 0;
  } catch (err) {
    if (err instanceof KeyRefused) { log('Hoʻike refused this runner’s key: it was revoked, or it is wrong or incomplete. Make a new one in Settings > Runners and run the new command.'); return 77; }
    if (err instanceof RequestRefused && refusal === 'runner_too_old') { log('This runner is too old for Hoʻike now. Copy the command from Hoʻike and run it again to get the current one.'); return 1; }
    log(`The runner stopped: ${err instanceof Error ? err.message : 'error'}`);
    return 1;
  }
}
