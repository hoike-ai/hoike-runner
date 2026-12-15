import { describe, it, expect } from 'vitest';
import {
  effectiveMutationProfile,
  assertMutationAllowed,
  FenceViolationError,
  type FenceHandle,
} from './fence.js';

const handle: FenceHandle = { id: 'abc123', env: 'staging', tag: 'SIM_abc123' };

describe('effectiveMutationProfile (§7 auto-downgrade)', () => {
  it('downgrades synthetic-tenant to read-only when no fence is available', () => {
    expect(effectiveMutationProfile('synthetic-tenant', false)).toBe('read-only');
  });
  it('keeps synthetic-tenant when a fence is available', () => {
    expect(effectiveMutationProfile('synthetic-tenant', true)).toBe('synthetic-tenant');
  });
  it('passes read-only and full through unchanged', () => {
    expect(effectiveMutationProfile('read-only', true)).toBe('read-only');
    expect(effectiveMutationProfile('full', false)).toBe('full');
  });
});

describe('assertMutationAllowed (§7 structural enforcement)', () => {
  it('refuses any mutation on a read-only env', () => {
    expect(() => assertMutationAllowed('read-only', handle)).toThrow(FenceViolationError);
    expect(() => assertMutationAllowed('read-only')).toThrow(/read-only/);
  });
  it('refuses mutation on synthetic-tenant without a fence', () => {
    expect(() => assertMutationAllowed('synthetic-tenant')).toThrow(/requires an active fence/);
  });
  it('allows mutation on synthetic-tenant with a fence', () => {
    expect(() => assertMutationAllowed('synthetic-tenant', handle)).not.toThrow();
  });
  it('allows mutation on full (fixture/dev)', () => {
    expect(() => assertMutationAllowed('full')).not.toThrow();
  });
});
