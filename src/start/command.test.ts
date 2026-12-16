import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { RUNNER_PACKAGE, runnerSetupCommand, runnerStartCommand } from './command.js';

const KEY = 'hoike_rnk_madeUpKey0123456789';
const input = { key: KEY, hoikeUrl: 'https://hoike.example.com', appUrl: 'http://localhost:3000' };

describe('the copied command block', () => {
  let dir: string | undefined;
  afterEach(() => { if (dir !== undefined) rmSync(dir, { recursive: true, force: true }); dir = undefined; });

  /** Pastes the block into a real shell, with a stand-in `npx` that reports what it was given. */
  function paste(block: string, shell = '/bin/sh'): { key: string; args: string[] } {
    dir = mkdtempSync(join(tmpdir(), 'runner-command-'));
    writeFileSync(join(dir, 'npx'), '#!/bin/sh\nprintf "%s\\0" "$HOIKE_RUNNER_KEY" "$@"\n');
    chmodSync(join(dir, 'npx'), 0o755);
    const out = execFileSync(shell, ['-c', block], { cwd: dir, env: { PATH: `${dir}:/usr/bin:/bin` }, encoding: 'utf8' });
    const [key, ...args] = out.split('\0').slice(0, -1);
    return { key: key!, args };
  }

  it('installs from the public repository with agent-browser pinned, and starts', () => {
    expect(paste(runnerStartCommand(input))).toEqual({
      key: KEY,
      args: ['-y', '-p', 'agent-browser@0.27.0', '-p', RUNNER_PACKAGE, 'hoike-runner', 'start', '--hoike', 'https://hoike.example.com', '--app', 'http://localhost:3000'],
    });
  });

  it('gives the key in the environment, never as an argument', () => {
    expect(paste(runnerStartCommand(input)).args.join(' ')).not.toContain(KEY);
  });

  it.each([
    "http://localhost:3000/a'; touch pwned; '",
    'http://localhost:3000/$(touch pwned)',
    'http://localhost:3000/`touch pwned`',
    'http://localhost:3000/?a=1&touch pwned',
    'http://localhost:3000/#;touch pwned',
  ])('an address cannot run anything: %s', (appUrl) => {
    for (const shell of ['/bin/sh', '/bin/bash', '/bin/zsh'].filter((s) => existsSync(s))) {
      const got = paste(runnerStartCommand({ ...input, appUrl }), shell);
      expect(got.args.at(-1)).toBe(new URL(appUrl).href);
      expect(existsSync(join(dir!, 'pwned'))).toBe(false);
      rmSync(dir!, { recursive: true, force: true });
    }
  });

  it.each(['', 'localhost', 'file:///etc/passwd', 'javascript:alert(1)', 'http://localhost:3000/\nrm -rf x', 'http://localhost:3000/\u001b[2J', 'http://me:hunter2@localhost:3000'])('refuses the address %j', (appUrl) => {
    expect(() => runnerStartCommand({ ...input, appUrl })).toThrow();
    expect(() => runnerStartCommand({ ...input, hoikeUrl: appUrl })).toThrow();
  });

  it('refuses something that is not a key, without repeating it', () => {
    for (const key of ['', 'sk_something_private', `${KEY}'; touch x; '`]) {
      let message = '';
      try { runnerStartCommand({ ...input, key }); } catch (err) { message = (err as Error).message; }
      expect(message).toMatch(/runner key/);
      if (key !== '') expect(message).not.toContain(key);
    }
  });
});

describe('the setup command block (Welcome)', () => {
  let dir: string | undefined;
  afterEach(() => { if (dir !== undefined) rmSync(dir, { recursive: true, force: true }); dir = undefined; });

  function paste(block: string, shell = '/bin/sh'): string[] {
    dir = mkdtempSync(join(tmpdir(), 'runner-setup-command-'));
    writeFileSync(join(dir, 'npx'), '#!/bin/sh\nprintf "%s\\0" "$@"\n');
    chmodSync(join(dir, 'npx'), 0o755);
    return execFileSync(shell, ['-c', block], { cwd: dir, env: { PATH: `${dir}:/usr/bin:/bin` }, encoding: 'utf8' }).split('\0').slice(0, -1);
  }

  it('installs from the public repository and runs setup for the product, with no key in it', () => {
    const block = runnerSetupCommand({ hoikeUrl: 'https://hoike.example.com/', product: 'shop' });
    expect(block).not.toContain('hoike_rnk_');
    for (const shell of ['/bin/sh', '/bin/bash', '/bin/zsh'].filter((s) => existsSync(s))) {
      expect(paste(block, shell)).toEqual(['-y', '-p', 'agent-browser@0.27.0', '-p', RUNNER_PACKAGE, 'hoike-runner', 'setup', '--hoike', 'https://hoike.example.com', '--product', 'shop']);
      rmSync(dir!, { recursive: true, force: true });
    }
  });

  it.each(['', "shop'; touch pwned; '", 'shop $(touch pwned)', '-shop', 'a'.repeat(101)])('refuses the product key %j', (product) => {
    expect(() => runnerSetupCommand({ hoikeUrl: 'https://hoike.example.com', product })).toThrow(/product key/);
  });

  it('refuses an address that is not one', () => {
    expect(() => runnerSetupCommand({ hoikeUrl: 'javascript:alert(1)', product: 'shop' })).toThrow();
  });
});

describe('the runner package', () => {
  it('is pinned to one full commit of the public repository, as a tarball (npm 10 npx cannot install git specs)', () => {
    expect(RUNNER_PACKAGE).toMatch(/^https:\/\/codeload\.github\.com\/hoike-ai\/hoike-runner\/tar\.gz\/[0-9a-f]{40}$/);
  });
});
