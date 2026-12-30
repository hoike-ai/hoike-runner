import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { JobEvent } from '../contract/index.js';
import { createAgentBrowserDriver } from '../medium/browser/agent-browser-driver.js';
import { AB_BIN, closeBrowser, privateAgentBrowserEnv } from '../medium/browser/real-chrome.testkit.js';
import { savedSessionsIn, type SavedSessions } from '../secrets/saved-sessions.js';
import { storeFor } from '../secrets/test-kit.js';
import { makeExecutor } from '../serve/execute.js';
import type { SessionDriverFactory } from './browser.js';
import { EMAIL, PASSWORD, lastingApp, lastingJob, type LastingApp } from './lasting-session.testkit.js';

// Opt-in: a session that lives in IndexedDB alone, and whose refresh token works once, in whole jobs with a new headless Chrome each.
//   HOIKE_AB_BIN=/path/to/agent-browser pnpm vitest run src/session/lasting-session.integration.test.ts

describe.skipIf(!AB_BIN)('a session that lasts from job to job, in a real browser', () => {
  const priv = privateAgentBrowserEnv();
  const made: Array<{ session: string; driver: ReturnType<typeof createAgentBrowserDriver> }> = [];
  const createDriver: SessionDriverFactory = (session, o) => {
    const driver = createAgentBrowserDriver(session, { binary: AB_BIN!, env: o.env, initScript: o.initScript });
    made.push({ session, driver });
    return driver;
  };
  let a: LastingApp;
  let dir: string;
  let sessions: SavedSessions;
  let log: string[];
  let run: (id: string, from?: string) => Promise<string | undefined>;
  beforeAll(async () => { a = await lastingApp(); });
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'hoike-lasting-'));
    sessions = savedSessionsIn(join(dir, 'sessions'));
    log = [];
    a.asked.length = 0;
    const execute = makeExecutor({ keyType: 'customer', version: '1', env: priv.env, createDriver, savedSessions: sessions, log: (l) => log.push(l), secrets: storeFor([a.app, a.auth], { owner_email: EMAIL, owner_password: PASSWORD }) });
    run = async (id, from) => {
      const events: JobEvent[] = [];
      await execute(lastingJob(a, id, from), { signal: new AbortController().signal, lost: false, emit: async (e: JobEvent) => { events.push(e); } } as never);
      return (events.at(-1) as { status?: string }).status;
    };
  });
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); });
  afterAll(async () => {
    for (const m of made) await closeBrowser(m.driver, { session: m.session, dir: priv.dir });
    await a.close();
    priv.cleanup();
  }, 60_000);

  it('three jobs in a row sign in once, and never use a token twice', async () => {
    for (const id of ['job_1', 'job_2', 'job_3']) expect(await run(id), id).toBe('passed');
    expect(a.asked.filter((x) => x !== 'refresh')).toEqual(['password']);
    const [file, ...more] = readdirSync(sessions.dir);
    expect(more).toEqual([]);
    expect(statSync(join(sessions.dir, file!)).mode & 0o777).toBe(0o600);
    expect(readFileSync(join(sessions.dir, file!), 'utf8')).not.toContain(PASSWORD);
  }, 120_000);

  it('two jobs of the same role at once take turns, so the token is never used twice', async () => {
    expect(await Promise.all([run('job_a'), run('job_b')])).toEqual(['passed', 'passed']);
    expect(a.asked.filter((x) => x !== 'refresh')).toEqual(['password']);
  }, 120_000);

  it('a sign-in that holds a locked key is refused in plain words, and nothing of it is kept', async () => {
    expect(await run('job_k', '/?locked')).toBe('passed');
    expect(readdirSync(sessions.dir)).toEqual([]);
    expect(log).toEqual([`job job_k: The sign-in of the role owner can’t be kept: ${a.app} keeps a locked key in its browser database “auth-local” (“users”), and a browser never lets a locked key be copied. So this role signs in again on every job.`]);
  }, 120_000);
});
