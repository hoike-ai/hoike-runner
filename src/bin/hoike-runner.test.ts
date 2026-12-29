import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const pkg = fileURLToPath(new URL('../..', import.meta.url));

let home: string;
beforeEach(() => { home = mkdtempSync(join(tmpdir(), 'cli-test-')); });
afterEach(() => { rmSync(home, { recursive: true, force: true }); });

const run = (...args: string[]) => spawnSync(process.execPath, ['--import', 'tsx', 'src/bin/hoike-runner.ts', ...args], {
  cwd: pkg, encoding: 'utf8', timeout: 30_000, env: { PATH: process.env['PATH'], HOME: home, XDG_CONFIG_HOME: join(home, 'config') },
});

describe('the command line', () => {
  it.each([[['--help']], [['-h']]])('%j prints the usage', (args) => {
    const got = run(...args);
    expect(got.status).toBe(0);
    expect(got.stdout).toMatch(/^usage: hoike-runner setup/);
    expect(got.stderr).not.toMatch(/hoike-runner/);
  });

  it.each([[['setup', '--help']], [['setup', '-h']]])('%j prints how to use setup', (args) => {
    const got = run(...args);
    expect(got.status).toBe(0);
    expect(got.stdout).toMatch(/^Usage: hoike-runner setup/);
    expect(got.stderr).not.toMatch(/hoike-runner/);
  });

  it('says the code and the path of a failure nothing expected', () => {
    const lock = join(home, 'config', 'hoike-runner', 'update.lock');
    mkdirSync(lock, { recursive: true, mode: 0o700 });
    const got = run('unlock');
    expect(got.status).toBe(1);
    expect(got.stderr).toMatch(/stopped: \w+ \(code [A-Z_]+, path [^)]*update\.lock/);
  });
});
