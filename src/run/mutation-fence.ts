import type { AppAdapter } from '../core/adapter.js';
import type { EnvName } from '../core/auth.js';
import type { FenceHandle, MutationProfile } from '../core/fence.js';
import { assertMutationAllowed } from '../core/fence.js';

/**
 * Per-run mutation gate. Constructed once from the adapter's already-resolved
 * (§7-downgraded) mutation profile plus any active fence handle. Every write
 * path in a run calls assertCanMutate() before mutating the environment; a
 * read-only run never mutates, so the guard refuses any accidental write.
 */
export class RunMutationGuard {
  constructor(
    readonly profile: MutationProfile,
    readonly fence?: FenceHandle,
  ) {}

  /** Whether this run may mutate. Mirrors assertMutationAllowed without throwing. */
  canMutate(): boolean {
    if (this.profile === 'read-only') return false;
    if (this.profile === 'synthetic-tenant' && this.fence === undefined) return false;
    return true;
  }

  /** Throws FenceViolationError when a mutation is not allowed (the gate). */
  assertCanMutate(): void {
    assertMutationAllowed(this.profile, this.fence);
  }
}

/**
 * Resolve a run's mutation guard from the adapter's env config (the profile is
 * already §7-downgraded by the adapter) plus an optional live fence handle.
 * Defaults to read-only when the env is unknown, so an unconfigured run is fail-safe.
 */
export function resolveRunMutationGuard(
  adapter: AppAdapter,
  env: EnvName,
  fence?: FenceHandle,
): RunMutationGuard {
  const profile: MutationProfile = adapter.environments[env]?.mutationProfile ?? 'read-only';
  return new RunMutationGuard(profile, fence);
}
