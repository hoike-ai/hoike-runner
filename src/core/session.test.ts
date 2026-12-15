import { describe, it, expect, vi } from 'vitest';
import { establishAuthenticatedSession } from './session.js';
import type { AppAdapter } from './adapter.js';
import type { BrowserDriver, A11ySnapshot } from './driver.js';
import type { BrowserAuthState, InteractiveAuthProvider, Role, EnvName } from './auth.js';
import { UnsupportedRoleError } from './auth.js';

function fakeDriver() {
  const calls: string[] = [];
  const driver: BrowserDriver = {
    open: async (url: string) => { calls.push(`open:${url}`); },
    applyAuth: async (s: BrowserAuthState) => { calls.push(`applyAuth:${s.role}:${s.cookies.length}`); },
    snapshot: async (): Promise<A11ySnapshot> => ({ url: '', sig: '', elements: [] }),
    dispatch: async () => {},
    close: async () => {},
  };
  return { driver, calls };
}

const CTX = { env: 'local' as EnvName, baseUrl: 'http://localhost:5040', sessionName: 's1' };

it('member: static signIn → open, applyAuth, re-open so the cookie applies', async () => {
  const { driver, calls } = fakeDriver();
  const adapter = {
    id: 'x', environments: {}, expectations: () => [],
    auth: { signIn: async (role: Role): Promise<BrowserAuthState> => ({ role, cookies: [{ name: 'c', value: 'v' }] }) },
  } as unknown as AppAdapter;
  await establishAuthenticatedSession(adapter, driver, { role: 'member', ...CTX });
  expect(calls).toEqual(['open:http://localhost:5040', 'applyAuth:member:1', 'open:http://localhost:5040']);
});

it('anonymous: no cookies → single open, no re-open', async () => {
  const { driver, calls } = fakeDriver();
  const adapter = {
    id: 'x', environments: {}, expectations: () => [],
    auth: { signIn: async (role: Role): Promise<BrowserAuthState> => ({ role, cookies: [] }) },
  } as unknown as AppAdapter;
  await establishAuthenticatedSession(adapter, driver, { role: 'anonymous', ...CTX });
  expect(calls).toEqual(['open:http://localhost:5040', 'applyAuth:anonymous:0']);
});

it('leader: static throws UnsupportedRole → interactive provider establishes', async () => {
  const { driver } = fakeDriver();
  const establish = vi.fn(async () => {});
  const interactiveAuth: InteractiveAuthProvider = {
    supports: (r) => r === 'leader' || r === 'admin',
    establish,
  };
  const adapter = {
    id: 'x', environments: {}, expectations: () => [],
    auth: { signIn: async (role: Role) => { throw new UnsupportedRoleError(role, 'interactive'); } },
    interactiveAuth,
  } as unknown as AppAdapter;
  await establishAuthenticatedSession(adapter, driver, { role: 'leader', ...CTX });
  expect(establish).toHaveBeenCalledWith('leader', 'local', { baseUrl: CTX.baseUrl, sessionName: CTX.sessionName });
});

it('throws UnsupportedRole when no provider serves the role', async () => {
  const { driver } = fakeDriver();
  const adapter = {
    id: 'x', environments: {}, expectations: () => [],
    auth: { signIn: async (role: Role) => { throw new UnsupportedRoleError(role, 'interactive'); } },
  } as unknown as AppAdapter;
  await expect(establishAuthenticatedSession(adapter, driver, { role: 'admin', ...CTX }))
    .rejects.toBeInstanceOf(UnsupportedRoleError);
});

it('re-throws non-UnsupportedRole errors from static signIn', async () => {
  const { driver } = fakeDriver();
  const adapter = {
    id: 'x', environments: {}, expectations: () => [],
    auth: { signIn: async () => { throw new Error('boom'); } },
  } as unknown as AppAdapter;
  await expect(establishAuthenticatedSession(adapter, driver, { role: 'member', ...CTX }))
    .rejects.toThrow('boom');
});

it('establishAuthenticatedSession passes the subject to signIn', async () => {
  const { driver } = fakeDriver();
  const signIn = vi.fn(async (role: Role): Promise<BrowserAuthState> => ({ role, cookies: [{ name: 'c', value: 'v' }] }));
  const adapter = { id: 'x', environments: {}, expectations: () => [], auth: { signIn } } as unknown as AppAdapter;
  const subject = { fixture: { 'member.id': 'mid-1', 'group.id': 'gid-1' } };
  await establishAuthenticatedSession(adapter, driver, { role: 'member', ...CTX, subject });
  expect(signIn).toHaveBeenCalledWith('member', 'local', subject);
  // No subject, as for every role today: signIn is called with none.
  signIn.mockClear();
  await establishAuthenticatedSession(adapter, driver, { role: 'leader', ...CTX });
  expect(signIn).toHaveBeenCalledWith('leader', 'local', undefined);
});
