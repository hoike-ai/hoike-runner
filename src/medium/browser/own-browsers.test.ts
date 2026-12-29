import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ownBrowsers, sweepBrowsers } from './own-browsers.js';
import { processRunning } from './session-kill.js';

// Real processes that stand for agent-browser's: they are known by the folder in their environment and what they are, as the real ones are.

describe('browsers of a runner that is gone', () => {
  let base = '';
  const made: ChildProcess[] = [];
  beforeEach(() => { base = mkdtempSync(join(tmpdir().length < 30 ? tmpdir() : '/tmp', 'obt-')); });
  afterEach(() => { for (const p of made.splice(0)) p.kill('SIGKILL'); rmSync(base, { recursive: true, force: true }); });

  const folder = (name: string, owner?: object): string => {
    const dir = join(base, name);
    mkdirSync(dir);
    if (owner !== undefined) writeFileSync(join(dir, 'owner.json'), JSON.stringify({ started: '1000000000', host: hostname(), ...owner }));
    return dir;
  };
  const start = async (dir: string, name: string): Promise<number> => {
    const p = spawn(process.execPath, ['-e', 'console.log(1);setInterval(()=>{},1000)', name], { env: { PATH: process.env['PATH'], AGENT_BROWSER_SOCKET_DIR: dir }, stdio: ['ignore', 'pipe', 'ignore'], detached: true });
    made.push(p);
    await new Promise((r) => p.stdout!.once('data', r));
    return p.pid!;
  };
  const gone = 2 ** 22 + 7; // above any process number

  it('are ended with their folder; another runner’s, another folder’s and another program are left', async () => {
    const left = folder('hoike-00000001', { pid: gone });
    const elsewhere = folder('hoike-00000003', { pid: gone, host: 'another-computer' });
    const unknown = folder('hoike-00000004');
    const chrome = await start(left, 'agent-browser-chrome-x');
    const program = await start(left, 'something-else');
    const others = await Promise.all([start(elsewhere, 'agent-browser-chrome-x'), start(unknown, 'agent-browser-chrome-x'), start(base, 'agent-browser-chrome-x')]);
    // A living process of the same number that started at another time is not the owner.
    const reused = folder('hoike-00000005', { pid: process.pid });
    expect(await sweepBrowsers(base)).toBe(1);
    expect(await processRunning(chrome)).toBe(false);
    for (const pid of [program, ...others]) expect(await processRunning(pid)).toBe(true);
    expect([left, reused, elsewhere, unknown].map((d) => existsSync(d))).toEqual([false, false, true, true]);
    // A start that is not a number was written by another version: it says nothing about the process.
    const older = folder('hoike-00000006', { pid: process.pid, started: 'Tue Dec 29 09:00:00 2026' });
    await sweepBrowsers(base);
    expect(existsSync(older)).toBe(true);
  }, 30_000);

  it('a runner has a private folder of its own while it runs, ends what it started, and gives the setting back', async () => {
    const env: NodeJS.ProcessEnv = { AGENT_BROWSER_SOCKET_DIR: base };
    const before = ['SIGINT', 'SIGTERM', 'exit'].map((e) => process.listenerCount(e));
    const own = await ownBrowsers({ env, stop: () => undefined, log: () => undefined });
    const dir = env['AGENT_BROWSER_SOCKET_DIR']!;
    expect(dir).toMatch(/\/hoike-[0-9a-f]{8}$/);
    expect(statSync(dir).mode & 0o777).toBe(0o700);
    expect(JSON.parse(readFileSync(join(dir, 'owner.json'), 'utf8'))).toMatchObject({ pid: process.pid, host: hostname() });
    expect(await sweepBrowsers(base)).toBe(0); // it runs
    expect(existsSync(dir)).toBe(true);
    const chrome = await start(dir, 'agent-browser-chrome-x');
    await Promise.all([own.end(), own.end()]);
    expect(await processRunning(chrome)).toBe(false);
    expect(readdirSync(base)).toEqual([]);
    expect(env).toEqual({ AGENT_BROWSER_SOCKET_DIR: base });
    expect(['SIGINT', 'SIGTERM', 'exit'].map((e) => process.listenerCount(e))).toEqual(before);
  }, 30_000);

  it('a folder too deep for a socket is not used, and the runner goes on', async () => {
    const deep = join(base, 'x'.repeat(60));
    const env: NodeJS.ProcessEnv = { AGENT_BROWSER_SOCKET_DIR: deep };
    const own = await ownBrowsers({ env, stop: () => undefined, log: () => undefined });
    expect(env['AGENT_BROWSER_SOCKET_DIR']).toBe(deep);
    await own.end();
  });
});
