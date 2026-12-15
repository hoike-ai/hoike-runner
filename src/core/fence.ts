import type { EnvName } from './auth.js';

/** How much an environment may be mutated (spec §3, §7). */
export type MutationProfile = 'full' | 'synthetic-tenant' | 'read-only';

/** A live isolation boundary for a run. Every entity a run creates is stamped
 *  with `tag`; teardown deletes exactly the tagged rows (spec §7). */
export interface FenceHandle {
  id: string;
  env: EnvName;
  tag: string;
}

/** Adapter capability: open and close a synthetic-tenant fence (spec §3). */
export interface FenceProvider {
  create(env: EnvName): Promise<FenceHandle>;
  teardown(handle: FenceHandle): Promise<{ deletedRows: number }>;
}

export class FenceViolationError extends Error {
  constructor(message: string) {
    super(`fence: ${message}`);
    this.name = 'FenceViolationError';
  }
}

/** §7 auto-downgrade: a synthetic-tenant env with no real fence is forced to
 *  read-only — the engine never mutates an env it cannot clean up. */
export function effectiveMutationProfile(declared: MutationProfile, hasFence: boolean): MutationProfile {
  if (declared === 'synthetic-tenant' && !hasFence) return 'read-only';
  return declared;
}

/** §7 structural enforcement: the engine refuses unfenced mutation. Callers
 *  invoke this before any mutating operation; it throws when disallowed. */
export function assertMutationAllowed(profile: MutationProfile, fence?: FenceHandle): void {
  if (profile === 'read-only') {
    throw new FenceViolationError('mutation refused: environment is read-only');
  }
  if (profile === 'synthetic-tenant' && !fence) {
    throw new FenceViolationError('mutation refused: synthetic-tenant env requires an active fence');
  }
  // 'full' (fixture/dev) — allowed.
}
