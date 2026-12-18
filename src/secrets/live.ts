import { statSync } from 'node:fs';
import { loadSecrets, secretsFileOf, type SecretStore } from './store.js';

// The secrets of a runner that keeps going: read again when the secrets file has changed, so that `hoike-runner secrets set` and `unset` take effect with no restart.
// `values()` is one object that only grows: what redacts from it keeps taking out a value that was replaced (a page may still show it), and takes out a new one from the
// moment it can be typed.

/** Throws `SecretsError` as `loadSecrets` does when the secrets can't be read now. A later change that can't be read is said once, and what was read before stays. */
export function liveSecrets(env: NodeJS.ProcessEnv, log: (line: string) => void): SecretStore {
  const path = secretsFileOf(env)?.path;
  const signature = (): string => {
    if (path === undefined) return '';
    try { const s = statSync(path); return `${String(s.ino)}:${String(s.size)}:${String(s.mtimeMs)}:${String(s.ctimeMs)}`; } catch { return 'none'; }
  };
  const held: Record<string, string> = {};
  let earlier = 0;
  const hold = (store: SecretStore): SecretStore => {
    for (const [name, value] of Object.entries(store.values())) {
      const was = held[name];
      // Kept under a name no secret can have.
      if (was !== undefined && was !== value) held[`${name}#${String(++earlier)}`] = was;
      held[name] = value;
    }
    return store;
  };
  let seen = signature();
  let current = hold(loadSecrets(env));
  const fresh = (): SecretStore => {
    const now = signature();
    if (now === seen) return current;
    seen = now;
    try {
      current = hold(loadSecrets(env));
    } catch (err) {
      log(`The secrets changed and couldn’t be read, so the ones read before are used. ${err instanceof Error ? err.message : ''}`.trim());
    }
    return current;
  };
  return {
    names: () => fresh().names(),
    get: (name) => fresh().get(name),
    values: () => { fresh(); return held; },
  };
}
