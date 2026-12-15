import { describe, it, expect } from 'vitest';
import type { AppAdapter } from '../core/adapter.js';
import type { FenceHandle } from '../core/fence.js';
import { FenceViolationError } from '../core/fence.js';
import { RunMutationGuard, resolveRunMutationGuard } from './mutation-fence.js';

// A minimal fake FenceHandle for testing guard logic without any real fence.
const FAKE_FENCE: FenceHandle = { id: 'fence-1', env: 'staging', tag: 'run-test-1' };

// ---------------------------------------------------------------------------
// Guard logic: canMutate() + assertCanMutate()
// ---------------------------------------------------------------------------

describe('RunMutationGuard — guard logic', () => {
  it('read-only: canMutate() is false', () => {
    const guard = new RunMutationGuard('read-only');
    expect(guard.canMutate()).toBe(false);
  });

  it('read-only: assertCanMutate() throws FenceViolationError', () => {
    const guard = new RunMutationGuard('read-only');
    expect(() => guard.assertCanMutate()).toThrowError(FenceViolationError);
  });

  it('synthetic-tenant without fence: canMutate() is false', () => {
    const guard = new RunMutationGuard('synthetic-tenant');
    expect(guard.canMutate()).toBe(false);
  });

  it('synthetic-tenant without fence: assertCanMutate() throws FenceViolationError', () => {
    const guard = new RunMutationGuard('synthetic-tenant');
    expect(() => guard.assertCanMutate()).toThrowError(FenceViolationError);
  });

  it('synthetic-tenant with a fence handle: canMutate() is true', () => {
    const guard = new RunMutationGuard('synthetic-tenant', FAKE_FENCE);
    expect(guard.canMutate()).toBe(true);
  });

  it('synthetic-tenant with a fence handle: assertCanMutate() does not throw', () => {
    const guard = new RunMutationGuard('synthetic-tenant', FAKE_FENCE);
    expect(() => guard.assertCanMutate()).not.toThrow();
  });

  it('full: canMutate() is true', () => {
    const guard = new RunMutationGuard('full');
    expect(guard.canMutate()).toBe(true);
  });

  it('full: assertCanMutate() does not throw', () => {
    const guard = new RunMutationGuard('full');
    expect(() => guard.assertCanMutate()).not.toThrow();
  });
});

// ---------------------------------------------------------------------------
// Resolver: resolveRunMutationGuard over a minimal typed fake AppAdapter
// ---------------------------------------------------------------------------

// Build a minimal fake AppAdapter that satisfies the fields the resolver reads.
// Only `environments` is needed; remaining fields are typed stubs that are never called.
function makeTestAdapter(): AppAdapter {
  const adapter: AppAdapter = {
    id: 'test',
    environments: {
      prod: { mutationProfile: 'read-only' },
      staging: { mutationProfile: 'synthetic-tenant' },
    },
    expectations: () => [],
  };
  return adapter;
}

describe('resolveRunMutationGuard — resolver', () => {
  it('prod env resolves to a read-only guard', () => {
    const adapter = makeTestAdapter();
    const guard = resolveRunMutationGuard(adapter, 'prod');
    expect(guard.profile).toBe('read-only');
    expect(guard.canMutate()).toBe(false);
  });

  it('staging env resolves to synthetic-tenant, canMutate() false without fence', () => {
    const adapter = makeTestAdapter();
    const guard = resolveRunMutationGuard(adapter, 'staging');
    expect(guard.profile).toBe('synthetic-tenant');
    expect(guard.canMutate()).toBe(false);
  });

  it('staging env with a fence handle: canMutate() is true', () => {
    const adapter = makeTestAdapter();
    const guard = resolveRunMutationGuard(adapter, 'staging', FAKE_FENCE);
    expect(guard.profile).toBe('synthetic-tenant');
    expect(guard.canMutate()).toBe(true);
    expect(guard.fence).toBe(FAKE_FENCE);
  });

  it('unknown env defaults to read-only (fail-safe)', () => {
    const adapter = makeTestAdapter();
    const guard = resolveRunMutationGuard(adapter, 'unknown-env');
    expect(guard.profile).toBe('read-only');
    expect(guard.canMutate()).toBe(false);
  });
});
