import { describe, it, expect } from 'vitest';
import { MemoryRowStore, evaluatePredicate, resolveObject } from './oracle.js';

describe('oracle', () => {
  it('resolves substitution refs', () => {
    expect(resolveObject({ owner_id: ':leaderId', name: 'lit' }, { leaderId: 'u1' }))
      .toEqual({ owner_id: 'u1', name: 'lit' });
  });

  it('passes when an exact-count + shape matcher holds', async () => {
    const store = new MemoryRowStore();
    store.insert('groups', { id: 'g1', owner_id: 'u1', status: 'active' });
    const diff = await evaluatePredicate(
      store,
      { rows: { groups: { exactly: 1, where: { owner_id: ':leaderId' }, shape: { status: 'active' } } } },
      { leaderId: 'u1' },
    );
    expect(diff.passed).toBe(true);
  });

  it('reports a count mismatch', async () => {
    const store = new MemoryRowStore();
    const diff = await evaluatePredicate(
      store,
      { rows: { groups: { exactly: 1, where: { owner_id: ':leaderId' } } } },
      { leaderId: 'u1' },
    );
    expect(diff.passed).toBe(false);
    expect(diff.diffs[0]?.kind).toBe('count');
  });

  it('reports a shape mismatch', async () => {
    const store = new MemoryRowStore();
    store.insert('groups', { id: 'g1', owner_id: 'u1', status: 'archived' });
    const diff = await evaluatePredicate(
      store,
      { rows: { groups: { where: { owner_id: ':leaderId' }, shape: { status: 'active' } } } },
      { leaderId: 'u1' },
    );
    expect(diff.passed).toBe(false);
    expect(diff.diffs[0]?.kind).toBe('shape');
  });

  it('passes when atLeast is satisfied', async () => {
    const store = new MemoryRowStore();
    store.insert('groups', { id: 'g1', owner_id: 'u1' });
    store.insert('groups', { id: 'g2', owner_id: 'u1' });
    const diff = await evaluatePredicate(
      store,
      { rows: { groups: { atLeast: 2, where: { owner_id: ':leaderId' } } } },
      { leaderId: 'u1' },
    );
    expect(diff.passed).toBe(true);
  });

  it('reports an atLeast shortfall as a count diff', async () => {
    const store = new MemoryRowStore();
    store.insert('groups', { id: 'g1', owner_id: 'u1' });
    const diff = await evaluatePredicate(
      store,
      { rows: { groups: { atLeast: 2, where: { owner_id: ':leaderId' } } } },
      { leaderId: 'u1' },
    );
    expect(diff.passed).toBe(false);
    expect(diff.diffs[0]?.kind).toBe('count');
  });
});
