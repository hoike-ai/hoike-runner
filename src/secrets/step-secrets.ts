export { secretNamesOf } from '../control/step-schema.js';
import type { RunnerKeyType } from '../contract/safety.js';
import { secretsForJob } from './named-secrets.js';
import type { SecretStore } from './store.js';

// Named secrets in a journey's own steps: a fill or type whose whole value is `{{secret.<name>}}`. The value is this runner's (secure store, file or HOIKE_SECRET_*), typed by
// the browser's wall (`named-secrets.ts`) on the app's own sites and the secret's allowed ones. Hoʻike sends the names with the job, never a value.

/** What Hoʻike's own runner says of a journey that types a secret. */
export const HOSTED_STEP_SECRETS = 'Hoʻike’s own runner doesn’t type saved secrets in journey steps yet; that is coming. Your own runner can run this journey now: '
  + 'start hoike-runner serve with a runner key for this product, and save each secret on that computer with hoike-runner secrets set <name>';

/**
 * Why this runner cannot run a journey whose steps type `names`, said before any browser opens, or undefined. Names only: a value is never in the answer.
 * A customer's runner needs each one in its own secrets, and in the job's list (`listed`): a name the job does not list is missing, in the same words as one that is not saved.
 * The answer gives the line that adds each missing one.
 */
export function cannotTypeStepSecrets(names: readonly string[], keyType: RunnerKeyType, secrets: SecretStore | undefined, listed: readonly string[]): string | undefined {
  if (names.length === 0) return undefined;
  if (keyType === 'hosted') return HOSTED_STEP_SECRETS;
  const mine = secrets !== undefined ? secretsForJob(secrets, listed) : undefined;
  const missing = names.filter((n) => mine?.get(n) === undefined);
  if (missing.length === 0) return undefined;
  return `this journey types ${missing.length === 1 ? 'a secret' : 'secrets'} this runner doesn’t have: ${missing.join(', ')}. On this runner’s computer, run `
    + `${missing.map((n) => `hoike-runner secrets set ${n}`).join(' and ')}, then run the journey again`;
}
