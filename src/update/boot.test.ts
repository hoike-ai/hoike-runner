import { execFileSync, spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

// Two processes started with different PATHs (a service set up from a minimal shell, a person's own terminal) read the same boot of the computer, so neither takes over the
// other's lock while its process is going. Real processes, in a temporary folder.

let home: string;
beforeEach(() => { home = mkdtempSync(join(tmpdir(), 'boot-')); });
afterEach(() => { rmSync(home, { recursive: true, force: true }); });

const LOCK = resolve(__dirname, 'lock.ts');

/** This boot's id, read the way the system gives it, whatever this process's PATH. */
function systemBoot(): string | undefined {
  try {
    if (process.platform === 'darwin') return execFileSync('/usr/sbin/sysctl', ['-n', 'kern.bootsessionuuid'], { encoding: 'utf8' }).trim();
    if (process.platform === 'linux') return readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
  } catch { /* none here */ }
  return undefined;
}

/** Runs `script` with Node and tsx, from this package, with a PATH that has only Node and the basic tools. Answers what it printed. */
function minimal(script: string): Promise<string> {
  return new Promise((done, fail) => {
    const child = spawn(process.execPath, ['--import', 'tsx', script], {
      cwd: __dirname, stdio: ['ignore', 'pipe', 'pipe'], env: { HOME: home, PATH: `${dirname(process.execPath)}:/usr/bin:/bin` },
    });
    let out = '';
    let err = '';
    child.stdout.on('data', (d: Buffer) => { out += d.toString(); });
    child.stderr.on('data', (d: Buffer) => { err += d.toString(); });
    child.on('error', fail);
    child.on('exit', (code) => { if (code !== 0) fail(new Error(err)); else done(out.trim()); });
  });
}

describe('the boot of the computer, read under a minimal PATH', () => {
  it.skipIf(systemBoot() === undefined)('is the system’s id, and a live holder’s lock is refused, not taken over', async () => {
    const boot = systemBoot()!;
    // A going process holds the lock, made in this boot.
    const holder = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60_000)'], { stdio: 'ignore' });
    try {
      const dir = join(home, 'config');
      const script = join(home, 'take.ts');
      writeFileSync(script, `
        import { mkdirSync, writeFileSync } from 'node:fs';
        import { bootOf, lockFileOf, takeLock } from ${JSON.stringify(LOCK)};
        const dir = ${JSON.stringify(dir)};
        mkdirSync(dir, { recursive: true, mode: 0o700 });
        writeFileSync(lockFileOf(dir), JSON.stringify({ pid: ${String(holder.pid)}, at: Date.now(), token: 'holder', boot: ${JSON.stringify(boot)} }) + '\\n');
        const got = takeLock(dir);
        process.stdout.write(JSON.stringify({ boot: bootOf(), ok: got.ok, holder: got.ok ? 0 : got.holder }));
      `);
      const said = JSON.parse(await minimal(script)) as { boot: string; ok: boolean; holder: number };
      expect(said.boot).toBe(boot);
      expect(said).toMatchObject({ ok: false, holder: holder.pid });
    } finally {
      holder.kill();
    }
  }, 60_000);
});
