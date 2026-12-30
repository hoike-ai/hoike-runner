import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { processRunning } from './session-kill.js';
import { startSignInChrome, sweepSignInChromes } from './sign-in-chrome.js';

// The sign-in window's Chrome never outlives the runner. Real processes stand for the runner and for Chrome.

describe.skipIf(process.platform === 'win32')('the Chrome a person signs in with', () => {
  let base = '';
  const made: ChildProcess[] = [];
  beforeEach(() => { base = mkdtempSync(join(tmpdir(), 'signin-chrome-')); });
  afterEach(() => { for (const p of made.splice(0)) p.kill('SIGKILL'); rmSync(base, { recursive: true, force: true }); });

  /** It says its id and its profile, and goes on until it is ended. */
  const chromePath = (): string => {
    const file = join(base, 'chrome');
    writeFileSync(file, `#!${process.execPath}
const profile = process.argv.find((a) => a.startsWith('--user-data-dir=')).split('=')[1];
require('node:fs').writeFileSync(profile + '/Cookies', 'a session');
require('node:fs').writeFileSync(${JSON.stringify(join(base, 'said.json'))}, JSON.stringify({ pid: process.pid, profile }));
setInterval(() => {}, 1000);
`);
    chmodSync(file, 0o755);
    return file;
  };
  const said = async (): Promise<{ pid: number; profile: string }> => {
    const { readFileSync } = await import('node:fs');
    return vi.waitFor(() => JSON.parse(readFileSync(join(base, 'said.json'), 'utf8')) as { pid: number; profile: string }, { timeout: 15_000 });
  };

  it('is ended with its profile, which only this user could open', async () => {
    const chrome = await startSignInChrome({ chromePath: chromePath(), args: [], env: process.env });
    const { pid, profile } = await said();
    expect(statSync(join(profile, '..')).mode & 0o777).toBe(0o700);
    await chrome.end();
    expect([await processRunning(pid), existsSync(join(profile, '..'))]).toEqual([false, false]);
  }, 30_000);

  it('goes with a runner that is killed, and its profile too', async () => {
    const script = join(base, 'runner.mts');
    writeFileSync(script, `
      const { startSignInChrome } = await import(${JSON.stringify(join(import.meta.dirname, 'sign-in-chrome.ts'))});
      await startSignInChrome({ chromePath: ${JSON.stringify(chromePath())}, args: [], env: process.env });
      setInterval(() => undefined, 1000);
    `);
    const runner = spawn(process.execPath, ['--import', 'tsx', script], { cwd: import.meta.dirname, stdio: 'ignore' });
    made.push(runner);
    const { pid, profile } = await said();
    // The watcher starts right after Chrome.
    await new Promise((r) => { setTimeout(r, 500); });
    runner.kill('SIGKILL');
    await once(runner, 'exit');
    await vi.waitFor(async () => { expect([await processRunning(pid), existsSync(join(profile, '..'))]).toEqual([false, false]); }, { timeout: 15_000, interval: 200 });
  }, 60_000);

  it('that is left all the same is ended by the next start; one of a runner that is there, or of another computer, is not', async () => {
    const gone = 2 ** 22 + 7; // above any process number
    const left = async (name: string, owner: object): Promise<{ folder: string; pid: number }> => {
      const folder = join(base, name);
      mkdirSync(join(folder, 'profile'), { recursive: true });
      writeFileSync(join(folder, 'owner.json'), JSON.stringify({ started: '1000000000', host: hostname(), ...owner }));
      const p = spawn(process.execPath, ['-e', 'console.log(1);setInterval(()=>{},1000)', `x=${folder}/profile`], { stdio: ['ignore', 'pipe', 'ignore'], detached: true });
      made.push(p);
      await once(p.stdout!, 'data');
      return { folder, pid: p.pid! };
    };
    const [old, elsewhere, other] = [await left('hoike-sign-in-aaaaaa', { pid: gone }), await left('hoike-sign-in-bbbbbb', { pid: gone, host: 'another-computer' }), await left('something-else', { pid: gone })];
    const mine = await left('hoike-sign-in-cccccc', { pid: process.pid, started: 'unknown' });
    expect(await sweepSignInChromes(base)).toBe(1);
    expect([await processRunning(old.pid), existsSync(old.folder)]).toEqual([false, false]);
    for (const p of [elsewhere, other, mine]) expect([await processRunning(p.pid), existsSync(p.folder)]).toEqual([true, true]);
  }, 30_000);
});
