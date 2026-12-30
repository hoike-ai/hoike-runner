import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { takeLock, waitForLock, withLockSync } from '../update/lock.js';
import { placeOf, writeProduct } from './files.js';
import { capLog } from './log-cap.js';
import type { Runner } from './process.js';
import { plistOf, unitOf, type ServiceSpec } from './service.js';
import { runSetup, runStatus, type SetupDeps } from './setup.js';
import { storedNodes } from './stored-node.js';

let home: string;
beforeEach(() => { home = mkdtempSync(join(tmpdir(), 'long-running-test-')); });
afterEach(() => { rmSync(home, { recursive: true, force: true }); });

const runner: Runner = { logFile: '/x/runner.log', running: () => undefined, start: async () => ({ ok: true, pid: 2 }), stop: async () => false };

describe('the stored Node path', () => {
  const node = "/home/a b/.nvm/versions/node/v22.0.0/bin/no'de & co";
  const spec: ServiceSpec = { id: 'runner', argv: [node, '/x/hoike-runner.js', 'start'], env: {}, cwd: '/x', logFile: '/x/log' };
  const file = (name: string, text: string): string => { const path = join(home, name); writeFileSync(path, text); return path; };

  it('is read from the command and from either kind of service file', () => {
    const command = file('hoike-runner', `#!/bin/sh\nPATH='/a':"$PATH"\nexport PATH\nexec '${node.replace(/'/g, "'\\''")}' '/x/hoike-runner.js' "$@"\n`);
    expect(storedNodes([command])).toEqual([node]);
    expect(storedNodes([file('a.plist', plistOf('ai.hoike.runner', spec))])).toEqual([node]);
    expect(storedNodes([file('a.service', unitOf(spec))])).toEqual([node]);
    expect(storedNodes([join(home, 'none')])).toEqual([]);
  });

  it('is checked by status, which says what to do when it is gone', () => {
    const dir = join(home, '.config', 'hoike-runner');
    writeProduct(placeOf(dir, new URL('https://hoike.example.com'), 'shop'), { hoike: 'https://hoike.example.com', product: 'shop', productName: 'Shop', folder: home, app: 'http://localhost:3000' });
    const status = (nodes: string[]): string => {
      const said: string[] = [];
      runStatus({ argv: [], env: {}, home, say: (l) => said.push(l), runner, storedNodes: () => nodes });
      return said.join('\n');
    };
    expect(status([process.execPath])).not.toContain('isn’t there');
    const gone = join(home, 'gone', 'node');
    expect(status([gone])).toContain(`Node at ${gone}, which isn’t there any more`);
    expect(status([gone])).toContain('run it again');
  });
});

describe('setup', () => {
  const run = async (over: Partial<SetupDeps>): Promise<{ code: number; said: string[] }> => {
    const said: string[] = [];
    const code = await runSetup({
      argv: ['--runner-only', '--product', 'shop'], env: {}, cwd: home, home, hostname: 'laptop', say: (l) => said.push(l), sleep: async () => undefined, now: () => 0,
      openBrowser: () => undefined, runner, claude: { find: () => undefined, addMcp: () => ({ ok: true, already: true }) },
      ask: undefined, out: () => undefined, browser: () => ({ ok: true }), appAnswers: async () => ({ ok: true }),
      fetch: (async () => { throw new Error('offline'); }) as typeof fetch, ...over,
    });
    return { code, said };
  };

  it('stops on Windows with one sentence, before anything is done', async () => {
    let asked = 0;
    const got = await run({ platform: 'win32', fetch: (async () => { asked++; throw new Error('offline'); }) as typeof fetch });
    expect(got.code).toBe(1);
    expect(got.said).toEqual(['Hoʻike’s runner doesn’t run on Windows yet, so run this setup in WSL, or on a Mac or Linux computer.']);
    expect(asked).toBe(0);
  });

  it('tells someone whose Node comes from nvm what removing it would do', async () => {
    const node = join(home, '.nvm', 'versions', 'node', 'v22.0.0', 'bin', 'node');
    const warned = async (path: string): Promise<boolean> => (await run({ node: path }).catch(() => ({ said: [] as string[] }))).said.join('\n').includes('nvm');
    const said: string[] = [];
    await run({ node, say: (l) => said.push(l) }).catch(() => undefined);
    expect(said.join('\n')).toContain('This Node comes from nvm');
    expect(await warned('/usr/local/bin/node')).toBe(false);
  });
});

describe('the runner’s log', () => {
  it('keeps only its last part once it is large, in the same file, at whole lines', () => {
    const file = join(home, 'runner.log');
    const lines = Array.from({ length: 2000 }, (_, i) => `line ${String(i)} ${'x'.repeat(50)}`);
    writeFileSync(file, `${lines.join('\n')}\n`);
    const inode = statSync(file).ino;
    capLog(file, { overBytes: 50_000, keepBytes: 10_000 });
    const left = readFileSync(file, 'utf8');
    expect(statSync(file).ino).toBe(inode);
    expect(left.length).toBeLessThanOrEqual(10_000);
    expect(left.length).toBeGreaterThan(9_000);
    expect(left).toMatch(/^line \d+ /);
    expect(left.endsWith(`${lines.at(-1)!}\n`)).toBe(true);
  });

  it('is left alone when small or absent', () => {
    const file = join(home, 'runner.log');
    capLog(file);
    writeFileSync(file, 'short\n');
    capLog(file);
    expect(readFileSync(file, 'utf8')).toBe('short\n');
  });
});

describe('a wait for the lock', () => {
  const holder = { pid: 111, alive: () => true, boot: () => 'boot-one' };

  it('is said once after two seconds', async () => {
    const dir = join(home, 'config');
    mkdirSync(dir, { recursive: true });
    takeLock(dir, holder);
    let t = 0;
    const said: Array<[number, number]> = [];
    await waitForLock(dir, 5_000, async (ms) => { t += ms; }, { ...holder, pid: 222, now: () => t, waiting: (pid) => said.push([t, pid]) });
    expect(said).toEqual([[2_500, 111]]);
  });

  it('is said by a command that waits in place too', () => {
    const dir = join(home, 'config2');
    takeLock(dir, holder);
    let t = 0;
    let said = 0;
    expect(() => withLockSync(dir, () => undefined, 5_000, { ...holder, pid: 222, now: () => (t += 100), waiting: () => { said++; } })).toThrow();
    expect(said).toBe(1);
  });
});
