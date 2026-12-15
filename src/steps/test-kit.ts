import { FixtureDriver, type BrowserDriver, type FixtureSpec } from '../core/driver.js';
import type { EngineEvent } from '../core/types.js';
import type { ClassifiedRequest, WritePolicy } from '../core/fixtures.js';
import type { StepContext } from './types.js';
import { createStepEngine, type StepEngineOptions } from './engine.js';

// Shared helpers for the step engine's tests. Not a test file itself.

export const TAG = 'hk3f9a1c';
export const NOW = new Date('2026-11-22T12:00:00Z');

/** A driver that counts what is dispatched (and what setDateField is asked), around the real FixtureDriver. */
export function spyDriver(spec: FixtureSpec): { driver: BrowserDriver & FixtureDriver; dispatched: EngineEvent[]; dateCalls: string[]; scriptCalls: string[]; rawCalls: string[][] } {
  const inner = new FixtureDriver(spec);
  const dispatched: EngineEvent[] = [];
  const dateCalls: string[] = [];
  const origDispatch = inner.dispatch.bind(inner);
  const origDate = inner.setDateField.bind(inner);
  inner.dispatch = async (e) => {
    dispatched.push(e);
    return origDispatch(e);
  };
  inner.setDateField = async (f, v) => {
    dateCalls.push(v);
    return origDate(f, v);
  };
  return { driver: inner, dispatched, dateCalls, get scriptCalls() { return inner.scriptCalls; }, get rawCalls() { return inner.rawCalls; } };
}

export function stepCtx(driver: BrowserDriver, over: Partial<StepContext> = {}): StepContext {
  return {
    driver,
    templates: { fixture: {}, gen: { tag: TAG, now: () => NOW } },
    writes: 'none',
    capture: 'light',
    ranSteps: new Set<string>(),
    deadline: Date.now() + 60_000,
    ...over,
  };
}

export const engine = (opts: StepEngineOptions = {}) => createStepEngine({ pollMs: 1, env: {}, ...opts });

/** Treats a non-GET to the fixture origin as a write; allows only /api/groups. */
export const policy: WritePolicy = {
  classify: (method, url) => (/^(GET|HEAD|OPTIONS)$/i.test(method) || !url.includes('/api/') ? 'read' : 'write'),
  allowed: (req) => (req.path.startsWith('/api/groups') ? { ok: true } : { ok: false, why: `${req.path} is not on the allowlist` }),
  attribute: (): never[] => [],
  blockedRoutes: [],
};

/** A HAR entry the FixtureDriver turns into an observed request. */
export const har = (method: string, url: string, status: number): unknown => ({
  startedDateTime: '2026-11-22T12:00:00.000Z',
  time: 10,
  request: { method, url },
  response: { status },
});

export type { ClassifiedRequest };
