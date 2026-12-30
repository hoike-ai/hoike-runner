import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { CONTRACT_VERSION, OWN_SESSION_EXPIRED, readOnlyRules, type FinishedEvent, type Job, type JobEvent } from '../contract/index.js';
import { createAgentBrowserDriver } from '../medium/browser/agent-browser-driver.js';
import { AB_BIN, closeBrowser, privateAgentBrowserEnv } from '../medium/browser/real-chrome.testkit.js';
import { savedSessionsIn, type SavedSessions } from '../secrets/saved-sessions.js';
import { makeExecutor } from '../serve/execute.js';
import { findChrome, thisMachine } from '../start/preflight.js';
import type { SessionDriverFactory } from './browser.js';
import { headlessChrome, pressButton, providerApp, type ProviderApp } from './own-sign-in.testkit.js';

// Opt-in: the whole of a person's own sign-in with real Chrome, against an app that signs in at a page standing in for the provider. The person's Chrome has no window here.
//   HOIKE_AB_BIN=/path/to/agent-browser pnpm vitest run src/session/own-window.integration.test.ts

describe.skipIf(!AB_BIN)('a person signs in themselves, in a real browser', () => {
  const priv = privateAgentBrowserEnv();
  const made: Array<{ session: string; driver: ReturnType<typeof createAgentBrowserDriver> }> = [];
  const createDriver: SessionDriverFactory = (session, o) => {
    const driver = createAgentBrowserDriver(session, { binary: AB_BIN!, env: o.env, initScript: o.initScript });
    made.push({ session, driver });
    return driver;
  };
  let a: ProviderApp;
  let dir: string;
  let sessions: SavedSessions;
  let chrome: ReturnType<typeof headlessChrome>;
  beforeAll(async () => {
    a = await providerApp();
    dir = mkdtempSync(join(tmpdir(), 'hoike-own-real-'));
    sessions = savedSessionsIn(join(dir, 'sessions'));
    const found = findChrome(thisMachine(process.env));
    if (!found.ok) throw new Error(found.problem);
    chrome = headlessChrome(found.path, dir);
  });
  afterAll(async () => {
    for (const m of made) await closeBrowser(m.driver, { session: m.session, dir: priv.dir });
    await a?.close();
    priv.cleanup();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }, 60_000);

  const common = () => ({
    contract: CONTRACT_VERSION, leaseId: 'lease_1', capture: 'light', secrets: [], browser: { device: 'Desktop' }, safety: { writes: 'none', rules: readOnlyRules([a.app]) },
    target: { product: { id: 'books' }, environment: { id: 'e', name: 'Local' }, baseUrl: `${a.app}/`, baseUrls: { web: `${a.app}/` }, allowedOrigins: [a.app], refusedHosts: [] },
  });
  const signInJob = () => ({ ...common(), jobId: 'own_1', kind: 'own_sign_in', maxSeconds: 200, signIn: { how: 'own_session', role: 'leader', origins: [] }, work: { role: 'leader', roleName: 'Leader', startPath: '/plans' } }) as unknown as Job;
  const journey = (id: string) => ({
    ...common(), jobId: id, kind: 'journey', maxSeconds: 100, signIn: { how: 'own_session', role: 'leader', origins: [] },
    work: { journeyId: 'j', name: 'Look', role: 'leader', window: {}, templates: { tag: 'hk000001' }, checks: [], steps: [{ id: 's1', event: { kind: 'navigate', payload: '/plans' }, checks: [{ kind: 'text', contains: 'Hello Leader' }] }] },
  }) as unknown as Job;
  const run = async (job: Job): Promise<FinishedEvent> => {
    const events: JobEvent[] = [];
    await makeExecutor({ keyType: 'customer', version: '1', env: priv.env, createDriver, savedSessions: sessions, chrome: () => ({ ok: true, path: chrome.path }), log: () => undefined })(
      job, { signal: new AbortController().signal, lost: false, emit: async (e: JobEvent) => { events.push(e); }, mayKeep: async () => ({ ok: true }) } as never);
    for (const sid of a.sessions) expect(JSON.stringify(events)).not.toContain(sid);
    return events.at(-1) as FinishedEvent;
  };
  /** The person presses the button once `when` holds, ticks no other site, and is gone from then on. Answers the sites the page asked about. */
  const personPresses = async (when: () => boolean): Promise<string[]> => {
    await vi.waitFor(() => { expect(chrome.buttonAddress()).toBeDefined(); expect(when()).toBe(true); }, { timeout: 60_000, interval: 200 });
    // The window shows the app by now.
    await new Promise((r) => { setTimeout(r, 1_500); });
    a.here = false;
    return pressButton(chrome.buttonAddress()!);
  };

  it('through the provider’s page: the app’s session is kept and nothing of the provider’s, jobs use it, and once the app forgets it a job stops with that', async () => {
    a.here = true;
    const [end, offered] = await Promise.all([run(signInJob()), personPresses(() => a.sessions.size > 0)]);
    expect(offered).toEqual([a.provider]);
    expect(end, JSON.stringify(end)).toMatchObject({ status: 'passed', ownSignIn: { ok: true, followed: [a.provider], sites: [] } });
    const profile = chrome.flags().find((f) => f.startsWith('--user-data-dir='))!.slice('--user-data-dir='.length);
    expect(existsSync(profile)).toBe(false);

    for (const id of ['jr_1', 'jr_2']) expect((await run(journey(id))).status, id).toBe('passed');
    a.sessions.clear();
    expect(await run(journey('jr_3'))).toMatchObject({ status: 'error', summary: { error: OWN_SESSION_EXPIRED } });
  }, 240_000);

  it('the button pressed with nobody signed in: it didn’t take, and it says so', async () => {
    rmSync(join(dir, 'flags'), { force: true });
    sessions.clear();
    const [end] = await Promise.all([run(signInJob()), personPresses(() => true)]);
    expect(end).toMatchObject({ status: 'failed', ownSignIn: { ok: false, reason: expect.stringMatching(/^The sign-in didn’t take/) } });
  }, 240_000);
});
