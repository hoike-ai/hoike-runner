import { describe, it, expect } from 'vitest';
import { InvariantRegistry, hasUrlInvariant } from './invariants.js';
import type { Invariant } from './invariants.js';
import type { A11ySnapshot } from './driver.js';

describe('invariants', () => {
  it('passes hasUrl when url present', () => {
    const reg = new InvariantRegistry();
    reg.register(hasUrlInvariant);
    const diffs = reg.run([{ id: 'core/has-url' }], { url: '/home', sig: 's', elements: [] });
    expect(diffs).toEqual([]);
  });

  it('fails hasUrl when url empty', () => {
    const reg = new InvariantRegistry();
    reg.register(hasUrlInvariant);
    const diffs = reg.run([{ id: 'core/has-url' }], { url: '', sig: 's', elements: [] });
    expect(diffs[0]?.kind).toBe('invariant-failed');
  });

  it('throws on an unregistered invariant id', () => {
    const reg = new InvariantRegistry();
    expect(() => reg.run([{ id: 'nope' }], { url: '/x', sig: 's', elements: [] })).toThrow(/nope/);
  });
});

const paramSnap: A11ySnapshot = { url: 'https://x', sig: 'uss:1', elements: [] };

const needsName: Invariant = {
  id: 'test/needs-name',
  check(_s, args) {
    const name = (args?.name as string | undefined) ?? '';
    return name === 'ok' ? null
      : { kind: 'invariant-failed', expected: 'ok', actual: name, message: `bad name ${name}` };
  },
};

describe('InvariantRegistry (parameterized)', () => {
  it('passes args from the ref to the invariant', () => {
    const reg = new InvariantRegistry();
    reg.register(needsName);
    expect(reg.run([{ id: 'test/needs-name', args: { name: 'ok' } }], paramSnap)).toEqual([]);
    expect(reg.run([{ id: 'test/needs-name', args: { name: 'no' } }], paramSnap)).toHaveLength(1);
  });

  it('still runs a parameterless invariant', () => {
    const reg = new InvariantRegistry();
    reg.register(hasUrlInvariant);
    expect(reg.run([{ id: 'core/has-url' }], paramSnap)).toEqual([]);
  });
});
