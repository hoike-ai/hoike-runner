import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { bootOf, LockBusy, lockFileOf } from '../update/lock.js';
import { foldOldProductsWaiting, readConfig } from './files.js';

// The runner folding product files from before runner.json in as it starts: the lock is waited for without blocking, and a stop gives up at once. In a temporary folder.

let dir: string;
const OLD = 'hoike.example.com--shop';
beforeEach(() => {
  dir = join(mkdtempSync(join(tmpdir(), 'fold-')), 'hoike-runner');
  mkdirSync(join(dir, 'products'), { recursive: true, mode: 0o700 });
  writeFileSync(join(dir, 'products', `${OLD}.json`), JSON.stringify({ hoike: 'https://hoike.example.com', product: 'shop', productName: 'Shop', app: 'http://localhost:3000', folder: '/p' }));
});
afterEach(() => { rmSync(join(dir, '..'), { recursive: true, force: true }); });

describe('folding old product files as the runner starts', () => {
  it('folds them in holding the lock', async () => {
    expect(await foldOldProductsWaiting(dir, 1_000, async () => undefined)).toEqual([OLD]);
    expect(readConfig(dir)?.products.map((p) => p.record.product)).toEqual(['shop']);
    expect(existsSync(lockFileOf(dir))).toBe(false);
  });

  it('waits for a lock another going process holds without blocking, and gives up when stopped', async () => {
    // The process that started this one is going: it holds the lock, made in this boot.
    writeFileSync(lockFileOf(dir), `${JSON.stringify({ pid: process.ppid, at: Date.now(), token: 'other', boot: bootOf() })}\n`);
    const stop = new AbortController();
    let waits = 0;
    let ticked = 0;
    const timer = setInterval(() => { ticked++; }, 1);
    try {
      const folding = foldOldProductsWaiting(dir, 60_000, async () => { if (++waits === 3) stop.abort(); await new Promise((r) => setTimeout(r, 5)); }, stop.signal);
      await expect(folding).rejects.toBeInstanceOf(LockBusy);
    } finally {
      clearInterval(timer);
    }
    // The event loop went on while it waited.
    expect(ticked).toBeGreaterThan(0);
    expect(existsSync(join(dir, 'products', `${OLD}.json`))).toBe(true);
    expect(readConfig(dir)).toBeUndefined();
  });
});
