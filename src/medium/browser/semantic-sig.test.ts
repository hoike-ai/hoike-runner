import { describe, it, expect, vi } from 'vitest';
import { withSemanticSig } from './semantic-sig.js';
import type { BrowserDriver, A11ySnapshot } from '../../core/driver.js';
import { computeUIStateSig } from '../../abstraction/ui-state-sig.js';

const SNAP: A11ySnapshot = {
  url: 'http://localhost:5040/groups/abc123/settings',
  sig: 'content-hash-placeholder',
  elements: [{ ref: 'e1', role: 'button', name: 'Save' }],
};

function fakeInner(overrides: Partial<Record<keyof BrowserDriver, unknown>> = {}) {
  const calls: string[] = [];
  const inner: BrowserDriver = {
    open: async (u: string) => { calls.push(`open:${u}`); },
    applyAuth: async () => { calls.push('applyAuth'); },
    dispatch: async () => { calls.push('dispatch'); },
    close: async () => { calls.push('close'); },
    snapshot: async (): Promise<A11ySnapshot> => { calls.push('snapshot'); return SNAP; },
    ...overrides,
  } as BrowserDriver;
  return { inner, calls };
}

it('replaces snapshot.sig with the semantic UIStateSig (route+role+structural)', async () => {
  const { inner } = fakeInner();
  const wrapped = withSemanticSig(inner, { role: 'leader' });
  const out = await wrapped.snapshot();
  const expected = computeUIStateSig({ url: SNAP.url, role: 'leader', snapshot: SNAP }).value;
  expect(out.sig).toBe(expected);
  expect(out.sig.startsWith('uss:v1:')).toBe(true);
  expect(out.sig).not.toBe('content-hash-placeholder');
  // other fields preserved
  expect(out.url).toBe(SNAP.url);
  expect(out.elements).toEqual(SNAP.elements);
});

it('feeds adapter facets into the signature', async () => {
  const { inner } = fakeInner();
  const wrapped = withSemanticSig(inner, { role: 'member', facets: { paywall: true } });
  const out = await wrapped.snapshot();
  const expected = computeUIStateSig({ url: SNAP.url, role: 'member', snapshot: SNAP, facets: { paywall: true } }).value;
  expect(out.sig).toBe(expected);
});

it('delegates open/applyAuth/dispatch/close to the inner driver', async () => {
  const { inner, calls } = fakeInner();
  const wrapped = withSemanticSig(inner, { role: 'leader' });
  await wrapped.open('http://x');
  await wrapped.applyAuth({ role: 'leader', cookies: [] });
  await wrapped.dispatch({ kind: 'navigate', payload: 'http://x' });
  await wrapped.close();
  expect(calls).toEqual(['open:http://x', 'applyAuth', 'dispatch', 'close']);
});
