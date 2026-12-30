import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { SavedState } from '../core/browser-state.js';
import { OWN_SESSION, savedSessionsIn, stateForSites } from './saved-sessions.js';

// One job at a time uses a saved session, across this computer's processes too; and what of a browser's state is kept.

const SITE = 'https://books.test';
const key = { product: 'books', role: 'owner', site: SITE };
const never = new AbortController().signal;

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'hoike-sessions-')); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

describe('holding a session', () => {
  it('makes a second job of the same product, role and site wait; another role, product or site does not', async () => {
    const sessions = savedSessionsIn(dir);
    const release = (await sessions.hold(key, never))!;
    let second = false;
    const waiting = sessions.hold(key, never).then((r) => { second = true; return r!; });
    for (const other of [{ ...key, role: 'admin' }, { ...key, product: 'shop' }, { ...key, site: 'https://shop.test' }]) (await sessions.hold(other, never))!();
    expect(second).toBe(false);
    release();
    (await waiting)();
    expect(readdirSync(dir)).toEqual([]);
  });

  it('is given up when the job that waits is stopped', async () => {
    const sessions = savedSessionsIn(dir);
    const release = (await sessions.hold(key, never))!;
    const stop = new AbortController();
    const waiting = sessions.hold(key, stop.signal);
    stop.abort();
    expect(await waiting).toBeUndefined();
    release();
    (await sessions.hold(key, never))!();
  });

  it('waits for another process that holds it, and takes it over when that process crashes', async () => {
    const script = join(dir, 'hold.mts');
    const folder = join(dir, 'sessions');
    writeFileSync(script, `
      const { savedSessionsIn } = await import(${JSON.stringify(join(__dirname, 'saved-sessions.ts'))});
      await savedSessionsIn(${JSON.stringify(folder)}).hold(${JSON.stringify(key)}, new AbortController().signal);
      console.log('held');
      setInterval(() => undefined, 1000);
    `);
    const child = spawn(process.execPath, ['--import', 'tsx', script], { cwd: __dirname, stdio: ['ignore', 'pipe', 'inherit'] });
    try {
      await once(child.stdout, 'data');
      const sessions = savedSessionsIn(folder);
      expect(statSync(join(folder, readdirSync(folder)[0]!)).mode & 0o777).toBe(0o600);
      const stop = new AbortController();
      const stopped = sessions.hold(key, stop.signal);
      setTimeout(() => { stop.abort(); }, 600);
      expect(await stopped).toBeUndefined();
      const waiting = sessions.hold(key, never);
      child.kill('SIGKILL');
      (await waiting)!();
      expect(readdirSync(folder)).toEqual([]);
    } finally {
      child.kill('SIGKILL');
    }
  }, 30_000);
});

describe('deleting sessions', () => {
  const state: SavedState = { cookies: [{ name: 'sid', value: 'v', domain: 'books.test' }], origins: [] };
  const own = (environment: string) => ({ recipe: OWN_SESSION, names: [], own: { environment, marks: { page: `${SITE}/`, outOnly: [], inOnly: ['a'] } } });
  const SOON = Date.now() + 60_000;
  /** Above any process number. */
  const gone = 2 ** 22 + 7;

  it('a person’s goes once Hoʻike no longer lists it for its role and environment, whatever the role still has elsewhere', () => {
    const sessions = savedSessionsIn(dir);
    const live = { ...key, site: 'https://live.books.test' };
    const [admin, shop, recipe] = [{ ...key, role: 'admin' }, { ...key, product: 'shop' }, { ...key, role: 'editor' }];
    for (const k of [key, admin, shop]) sessions.write(k, own('local'), state);
    sessions.write(live, own('live'), state);
    sessions.write(recipe, { recipe: 'r', names: [] }, state);
    expect(sessions.keepOwn('books', [{ role: 'owner', environment: 'live' }, { role: 'admin', environment: 'local' }], SOON)).toBe(1);
    expect([key, live, admin, shop, recipe].map((k) => sessions.has(k))).toEqual([false, true, true, true, true]);
    // The roles with a recipe say nothing of a person's.
    expect(sessions.keepRoles('books', new Set())).toBe(1);
    expect([live, admin, recipe].map((k) => sessions.has(k))).toEqual([true, true, false]);
  });

  it('but not one that was saved after Hoʻike was asked', () => {
    const sessions = savedSessionsIn(dir);
    const asOf = Date.now() - 1;
    sessions.write(key, own('local'), state);
    expect(sessions.keepOwn('books', [], asOf)).toBe(0);
    expect(sessions.own(key)).toMatchObject({ inOnly: ['a'] });
  });

  it('a new one of a person’s takes the place of the environment’s at its old address, and of no other', () => {
    const sessions = savedSessionsIn(dir);
    const [moved, live] = [{ ...key, site: 'https://new.books.test' }, { ...key, site: 'https://live.books.test' }];
    sessions.write(key, own('local'), state);
    sessions.write(live, own('live'), state);
    sessions.write(moved, own('local'), state);
    expect([key, live, moved].map((k) => sessions.has(k))).toEqual([false, true, true]);
  });

  /** A write that was cut off, one that another process is at, and a file from before version 2. */
  const leave = (): void => {
    const [saved] = readdirSync(dir).filter((n) => n.endsWith('.json'));
    for (const pid of [gone, process.pid, process.ppid]) writeFileSync(join(dir, `${saved!}.${String(pid)}.new`), '{"state":"a session"}', { mode: 0o600 });
    writeFileSync(join(dir, `${'0'.repeat(40)}.json`), JSON.stringify({ v: 1, ...key, recipe: 'r', names: [], state }), { mode: 0o600 });
  };

  it('takes along every write that was cut off and every file it can’t read, and leaves a write that is under way', () => {
    const sessions = savedSessionsIn(dir);
    for (const sweep of [() => sessions.keepRoles('books', new Set(['owner'])), () => sessions.dropNaming(['nothing']), () => sessions.keepOwn('books', [], SOON)]) {
      sessions.write(key, { recipe: 'r', names: [] }, state);
      leave();
      expect(sweep()).toBe(0);
      expect(readdirSync(dir).map((n) => n.slice(40)).sort()).toEqual(['.json', `.json.${String(process.ppid)}.new`]);
    }
  });

  it('clearing leaves nothing at all', () => {
    const sessions = savedSessionsIn(dir);
    sessions.write(key, { recipe: 'r', names: [] }, state);
    leave();
    expect(sessions.clear()).toBe(5);
    expect(readdirSync(dir)).toEqual([]);
  });
});

describe('what is kept of a browser’s state', () => {
  const database = { name: 'auth', version: 1, keys: [], stores: [{ name: 'users', keyPath: null, autoIncrement: false, indexes: [], records: [['user', 'token-1234']] }] };

  it('IndexedDB is kept for the exact sites, comes back as it was written, and a file of another shape is not read', () => {
    const state = stateForSites({ cookies: [], origins: [{ origin: SITE, localStorage: [], indexedDB: [database, { name: 'odd' }, null] }, { origin: 'https://evil.test', localStorage: [], indexedDB: [database] }] }, [SITE]);
    expect(state).toEqual({ cookies: [], origins: [{ origin: SITE, localStorage: [], indexedDB: [database] }] });
    const sessions = savedSessionsIn(dir);
    sessions.write(key, { recipe: 'r', names: ['owner_password'] }, state as SavedState);
    expect(sessions.has(key)).toBe(true);
    expect(sessions.read(key, 'r', [SITE])).toEqual(state);
    const file = join(dir, readdirSync(dir)[0]!);
    writeFileSync(file, JSON.stringify({ v: 1, ...key, recipe: 'r', names: [], state }), { mode: 0o600 });
    expect(sessions.read(key, 'r', [SITE])).toBeUndefined();
  });
});
