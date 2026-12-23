import { homedir, platform, arch } from 'node:os';
import { DEFAULT_RUNNER_SETTINGS } from '../contract/safety.js';
import { loadSettings, settingsPathOf } from '../local/settings.js';
import { hostPortsOf, inContainer, startHostForwarder, type HostAccess } from '../net/host-forwarder.js';
import { liveSecrets } from '../secrets/live.js';
import { RunnerClient } from '../serve/client.js';
import { makeExecutor } from '../serve/execute.js';
import { serve, type JobExecutor } from '../serve/serve.js';

// The runner inside a CI job: it takes the journeys of one check, with a key that works for nothing else, until the check is over. Test passwords
// come from HOIKE_SECRET_<NAME> in the job's environment, as for any runner.

export interface ServeHere {
  hoike: string;
  key: string;
  env: NodeJS.ProcessEnv;
  version: string;
  /** Aborted when the check is over: no more work is asked for, and what is held finishes. */
  drain: AbortSignal;
  /** Aborted when the job itself is stopping. */
  signal: AbortSignal;
  log: (line: string) => void;
  /** A seam for tests. */
  execute?: JobExecutor | undefined;
}

export async function serveHere(opts: ServeHere): Promise<void> {
  const { env, log } = opts;
  const loaded = loadSettings(settingsPathOf(env));
  if (loaded.problem !== undefined) throw new Error(loaded.problem);
  const settings = loaded.settings ?? DEFAULT_RUNNER_SETTINGS;
  const secrets = liveSecrets(env, log);
  if (secrets.names().length > 0) log(`secrets by name: ${secrets.names().join(', ')}`);
  let hostAccess: HostAccess | undefined;
  if (inContainer(env)) hostAccess = await startHostForwarder({ ports: hostPortsOf(env), log });
  try {
    await serve({
      hoikeUrl: opts.hoike,
      client: new RunnerClient({ baseUrl: opts.hoike, key: opts.key }),
      config: { concurrency: 1 }, version: opts.version, platform: `${platform()}-${arch()}`, kinds: ['journey'],
      execute: opts.execute ?? makeExecutor({ keyType: 'customer', version: opts.version, settings, maxSessions: 1, secrets, env: { HOME: homedir(), ...env }, ...(hostAccess !== undefined ? { hostAccess } : {}) }),
      secretValues: () => secrets.values(), signal: opts.signal, drain: opts.drain, log,
    });
  } finally {
    await hostAccess?.close();
  }
}
