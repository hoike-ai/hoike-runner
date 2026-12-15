import { expect } from 'vitest';
import { acceptSessionAnswer } from '../contract/accept.js';
import { readOnlyRules } from '../contract/safety.js';
import type { SessionAnswer, SessionCommandKind, SessionDone, SessionFailure } from '../contract/session.js';
import { CONTRACT_VERSION } from '../contract/version.js';
import type { SessionService } from './service.js';

// Helpers for the session service's tests. Not a test file itself.

type Raw = Record<string, any>; // a job as it arrives: not yet checked

export function sessionJob(origin: string, change: (j: Raw) => void = () => undefined): Raw {
  const j: Raw = {
    contract: CONTRACT_VERSION, jobId: 'ses_1', leaseId: 'lease_1', kind: 'session', capture: 'light', maxSeconds: 600,
    target: { product: { id: 'books' }, environment: { id: 'books-staging', name: 'staging', kind: 'tested' }, baseUrl: `${origin}/`, baseUrls: { web: `${origin}/` }, allowedOrigins: [origin], productionHosts: ['www.books-live.test'] },
    signIn: { how: 'visitor', role: 'anonymous' },
    safety: { writes: 'none', rules: readOnlyRules([origin]) },
    browser: { device: 'Desktop' },
    work: { role: 'anonymous', idleSeconds: 300 },
  };
  change(j);
  return j;
}

let n = 0;
/** Sends a command as it would arrive, and checks the answer as Hoʻike would: over the wire, against the contract. */
export async function send(service: SessionService, kind: string, body: Raw = {}): Promise<SessionAnswer> {
  const templates = kind === 'execute' ? { templates: { fixture: {}, tag: 'hk000001' } } : {};
  const answer = await service.handle({ contract: CONTRACT_VERSION, jobId: 'ses_1', leaseId: 'lease_1', commandId: `c_${String(++n)}`, kind, ...templates, ...body });
  const read = acceptSessionAnswer(JSON.parse(JSON.stringify(answer)));
  expect(read.ok ? '' : read.message).toBe('');
  return answer;
}
export async function done<K extends SessionCommandKind>(service: SessionService, kind: K, body: Raw = {}): Promise<SessionDone<K>> {
  const a = await send(service, kind, body);
  if (!a.ok) throw new Error(`${a.code}: ${a.message}`);
  return a as SessionDone<K>;
}
export async function refusal(service: SessionService, kind: string, body: Raw = {}): Promise<SessionFailure> {
  const a = await send(service, kind, body);
  if (a.ok) throw new Error(`${kind} was not refused`);
  return a;
}
export const script = (payload: string): Raw => ({ steps: [{ event: { kind: 'script', payload } }] });
export const raw = (...argv: string[]): Raw => ({ steps: [{ event: { kind: 'raw', payload: argv } }] });
