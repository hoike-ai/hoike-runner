import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { changeSecretsFile, changeSecretsFileSoon, readSecretsFile } from './secrets-file.js';

// Writers of one secrets file: replicas that share a volume, and a person's command beside them. None loses another's change, and none waits for ever for one that crashed.

let dir: string;
let where: { path: string; ownFolder: boolean };
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'hoike-file-')); where = { path: join(dir, 'secrets.json'), ownFolder: false }; });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });
const lock = (): string => `${where.path}.lock`;

describe('changing the secrets file', () => {
  it('writers at the same time lose no change, and leave nothing but the file, readable by its owner only', async () => {
    const names = Array.from({ length: 25 }, (_, i) => `name_${String(i)}`);
    await Promise.all(names.map((n) => changeSecretsFileSoon(where, (all) => { all[n] = `value of ${n}`; })));
    changeSecretsFile(where, (all) => { all['by_command'] = 'a value'; });
    expect(Object.keys(readSecretsFile(where.path)).sort()).toEqual([...names, 'by_command'].sort());
    expect(readdirSync(dir)).toEqual(['secrets.json']);
    expect(statSync(where.path).mode & 0o777).toBe(0o600);
  });

  it('a change that throws, or that makes a value nobody can use, leaves the file as it was', () => {
    changeSecretsFile(where, (all) => { all['a_name'] = 'first'; });
    const before = readFileSync(where.path, 'utf8');
    expect(() => changeSecretsFile(where, (all) => { delete all['a_name']; throw new Error('stop'); })).toThrow('stop');
    expect(() => changeSecretsFile(where, (all) => { all['a_name'] = 'abc'; })).toThrow(/shorter than 4/);
    expect(readFileSync(where.path, 'utf8')).toBe(before);
    expect(existsSync(lock())).toBe(false);
  });

  it('a lock whose writer is gone is taken over, and one that changes hands is waited for', async () => {
    writeFileSync(lock(), 'left by a crash');
    await changeSecretsFileSoon(where, (all) => { all['after_crash'] = 'value'; }, { leftOverMs: 150, waitMs: 5_000 });
    expect(Object.keys(readSecretsFile(where.path))).toEqual(['after_crash']);
    // Other writers, one after another: the lock is never one of a crash, however long they take together.
    let n = 0;
    const next = (): void => writeFileSync(lock(), `writer ${String(n++)}`);
    next();
    const others = setInterval(next, 40);
    try {
      await expect(changeSecretsFileSoon(where, () => undefined, { leftOverMs: 400, waitMs: 1_000, rewrite: true })).rejects.toThrow(/is being changed by another runner or command/);
    } finally { clearInterval(others); }
  });

  it('a writer whose lock was taken over meanwhile writes nothing', () => {
    changeSecretsFile(where, (all) => { all['a_name'] = 'first'; });
    expect(() => changeSecretsFile(where, (all) => { all['a_name'] = 'late'; writeFileSync(lock(), 'another writer'); })).toThrow(/being changed by another/);
    expect(readSecretsFile(where.path)).toEqual({ a_name: 'first' });
    expect(readFileSync(lock(), 'utf8')).toBe('another writer'); // and the other's lock stays
  });

  it('holds between processes too', async () => {
    writeFileSync(where.path, '{}', { mode: 0o600 });
    // Another process that holds the lock for a moment, as any writer does: made, the file written, taken away.
    const script = `const fs=require('fs');fs.writeFileSync(${JSON.stringify(lock())},'p',{flag:'wx'});process.stdout.write('held');setTimeout(()=>{fs.writeFileSync(${JSON.stringify(where.path)},'{"theirs":"value"}');fs.rmSync(${JSON.stringify(lock())});},400)`;
    const child = spawn(process.execPath, ['-e', script], { stdio: ['ignore', 'pipe', 'inherit'] });
    await new Promise((r) => child.stdout.once('data', r));
    await changeSecretsFileSoon(where, (all) => { all['ours'] = 'value'; });
    expect(readSecretsFile(where.path)).toEqual({ theirs: 'value', ours: 'value' });
  });
});
