import { spawn, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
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

  it('serve prints what Hoʻike says with no order for a CI system and nothing that turns the line', async () => {
    const message = 'Stop\n::error::x ##[error]y \u202ez';
    const server = createServer((req, res) => {
      req.resume();
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify(req.url?.endsWith('/claim') === true ? { status: 'refused', code: 'key_revoked', message } : {}));
    });
    await new Promise<void>((r) => { server.listen(0, '127.0.0.1', r); });
    try {
      const child = spawn(process.execPath, ['--import', 'tsx', 'src/bin/hoike-runner.ts', 'serve'], {
        cwd: pkg, timeout: 30_000,
        env: { PATH: process.env['PATH'], HOME: home, XDG_CONFIG_HOME: join(home, 'config'), HOIKE_URL: `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`, HOIKE_RUNNER_KEY: 'hoike_rnk_0123456789abcdefghij' },
      });
      let printed = '';
      child.stderr.on('data', (d: Buffer) => { printed += d.toString('utf8'); });
      expect(await new Promise((r) => { child.on('close', r); })).toBe(77);
      expect(printed).toContain('Stop');
      expect(printed).not.toMatch(/^\s*::|##\[|\u202e/m);
    } finally {
      server.close();
    }
  }, 40_000);

  it('says the code and the path of a failure nothing expected', () => {
    const lock = join(home, 'config', 'hoike-runner', 'update.lock');
    mkdirSync(lock, { recursive: true, mode: 0o700 });
    const got = run('unlock');
    expect(got.status).toBe(1);
    expect(got.stderr).toMatch(/stopped: \w+ \(code [A-Z_]+, path [^)]*update\.lock/);
  });
});
