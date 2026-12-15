import { readFileSync, statSync } from 'node:fs';
import type { RunnerKeyType } from '../contract/safety.js';

// What `hoike-runner serve` reads at start. The key comes from a mounted file or an environment variable and is never printed. Nothing here is baked into an image.

export interface ServeConfig {
  /** Where the server is, with no trailing slash. */
  url: string;
  key: string;
  /** `hosted` only when the image is configured so (`HOIKE_RUNNER_TYPE=hosted`). Hoʻike decides it on its own side from the key's row, so this only makes the runner stricter. */
  keyType: RunnerKeyType;
  /** How many jobs at once. */
  concurrency: number;
  egressProxy?: string;
}

export class ConfigError extends Error {
  constructor(message: string) { super(message); this.name = 'ConfigError'; }
}

const KEY_SHAPE = /^hoike_rnk_[A-Za-z0-9_-]{10,}$/;

const code = (err: unknown): string | undefined => (err as { code?: string } | null)?.code;

/**
 * The key file. Hosted: it must exist, be readable by this user, and not be readable by everyone (`/run/hoike/runner.key` is written for uid 1000 only, mode 0400, by the
 * deploy's setup). A customer's mounted file (a Kubernetes or Docker secret is often 0644) is only checked for being there and readable.
 */
function readKeyFile(file: string, hosted: boolean, read: (path: string) => string, modeOf: ((path: string) => number) | undefined): string {
  if (hosted && modeOf !== undefined) {
    let bits: number;
    try {
      bits = modeOf(file);
    } catch (err) {
      if (code(err) === 'EACCES') throw new ConfigError(`The key file ${file} is there, but this user cannot read it. It must be readable by uid 1000 (the runner's user). The hosted runner does not start.`);
      throw new ConfigError(`The key file ${file} is missing. The deploy writes it before the hosted runner starts. The hosted runner does not start.`);
    }
    if ((bits & 0o004) !== 0) throw new ConfigError(`The key file ${file} can be read by every user on the machine (mode ${(bits & 0o777).toString(8)}). Make it readable by uid 1000 only (mode 0400). The hosted runner does not start.`);
  }
  try {
    return read(file).trim();
  } catch (err) {
    if (code(err) === 'EACCES') throw new ConfigError(`The key file ${file} is there, but this user cannot read it. It must be readable by uid 1000 (the runner's user).`);
    if (code(err) === 'ENOENT') throw new ConfigError(`The key file ${file} is missing.`);
    throw new ConfigError(`The key file ${file} could not be read.`);
  }
}

/** Reads the settings, or throws a `ConfigError` that says what to set. The hosted runner refuses to start without the egress proxy. */
export function readServeConfig(
  env: NodeJS.ProcessEnv,
  readFile?: (path: string) => string,
  /** The file's permission bits (throws `ENOENT`, `EACCES`). Real when the file is read for real; a test that passes its own `readFile` checks no modes unless it passes this too. */
  modeOf?: (path: string) => number,
): ServeConfig {
  const read = readFile ?? ((p: string): string => readFileSync(p, 'utf8'));
  const mode = modeOf ?? (readFile === undefined ? (p: string): number => statSync(p).mode : undefined);
  const url = env['HOIKE_URL']?.trim().replace(/\/+$/, '');
  if (url === undefined || url === '') throw new ConfigError('HOIKE_URL is not set: it is the address of the Hoʻike server.');
  try {
    const u = new URL(url);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('protocol');
  } catch {
    throw new ConfigError('HOIKE_URL is not an http or https address.');
  }

  const type = env['HOIKE_RUNNER_TYPE']?.trim() || 'customer';
  if (type !== 'hosted' && type !== 'customer') throw new ConfigError('HOIKE_RUNNER_TYPE is hosted or customer.');

  const file = env['HOIKE_RUNNER_KEY_FILE']?.trim();
  const direct = env['HOIKE_RUNNER_KEY']?.trim();
  if ((file ?? '') !== '' && (direct ?? '') !== '') throw new ConfigError('Set HOIKE_RUNNER_KEY or HOIKE_RUNNER_KEY_FILE, not both.');
  let key: string;
  if (file !== undefined && file !== '') {
    key = readKeyFile(file, type === 'hosted', read, mode);
  } else if (direct !== undefined && direct !== '') {
    key = direct;
  } else {
    throw new ConfigError('No runner key: set HOIKE_RUNNER_KEY_FILE (a mounted file) or HOIKE_RUNNER_KEY.');
  }
  if (!KEY_SHAPE.test(key)) throw new ConfigError('The runner key is not a Hoʻike runner key (it starts with hoike_rnk_).');

  const egressProxy = env['HOIKE_EGRESS_PROXY']?.trim() || undefined;
  if (type === 'hosted' && egressProxy === undefined) {
    throw new ConfigError('The hosted runner needs HOIKE_EGRESS_PROXY: without the egress proxy it would reach private addresses. It does not start.');
  }

  const raw = env['HOIKE_RUNNER_CONCURRENCY']?.trim();
  const concurrency = raw === undefined || raw === '' ? 1 : Number(raw);
  if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 20) throw new ConfigError('HOIKE_RUNNER_CONCURRENCY is a whole number from 1 to 20.');

  return { url, key, keyType: type, concurrency, ...(egressProxy !== undefined ? { egressProxy } : {}) };
}
