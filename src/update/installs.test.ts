import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { endOf, markPending, markWorking, readInstalls, skippedWhy, startOf, stopAsked, unskip } from './installs.js';
import { takeLock, unlock, waitForLock } from './lock.js';

// The record of installed releases, going back to the copy before one that doesn't start, and the computer's update lock. All in a temporary folder.

let dir: string;
let app: string;
beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'installs-test-')));
  app = join(dir, 'app');
});
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

const NEW = 'b'.repeat(40);
const OLD = 'a'.repeat(40);

/** An installed copy and the one before it, each saying which it is. */
function copies(): void {
  for (const [folder, source] of [[app, NEW], [`${app}.previous`, OLD]] as const) {
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, 'which'), source);
  }
}
const which = (folder: string): string => readFileSync(join(folder, 'which'), 'utf8');

describe('going back after an update that doesn’t start', () => {
  it('after two crashes before it asked for work, the next start puts the copy before it back and skips that release from then on', () => {
    copies();
    markPending(dir, NEW);
    expect(startOf(dir, app, NEW)).toEqual({ kind: 'none' });
    endOf(dir, NEW, 1); // it crashes
    expect(startOf(dir, app, NEW)).toEqual({ kind: 'none' });
    endOf(dir, NEW, 78); // and stops again with something it can't do
    expect(startOf(dir, app, NEW)).toEqual({ kind: 'rolledBack', source: NEW });
    expect(which(app)).toBe(OLD);
    expect(existsSync(`${app}.previous`)).toBe(false);
    expect(existsSync(`${app}.bad`)).toBe(false);
    expect(readInstalls(dir).pending).toBeUndefined();
    expect(skippedWhy(dir, NEW)).toBe('it was installed here and stopped twice before it asked for work');
    // The copy before runs now: none of this is about it.
    expect(startOf(dir, app, OLD)).toEqual({ kind: 'none' });
  });

  it('starts that end as asked (a restart for an update or a config change, a stop, a reboot) never count, however many, with the app down', () => {
    copies();
    markPending(dir, NEW);
    for (const code of [0, 75, 0, 0, 75, 77]) {
      expect(startOf(dir, app, NEW)).toEqual({ kind: 'none' });
      endOf(dir, NEW, code);
    }
    expect(startOf(dir, app, NEW)).toEqual({ kind: 'none' });
    expect(which(app)).toBe(NEW);
    expect(skippedWhy(dir, NEW)).toBeUndefined();
  });

  it('a run killed while it winds down after it was asked to stop doesn’t count as a crash', () => {
    copies();
    markPending(dir, NEW);
    for (let i = 0; i < 3; i++) {
      expect(startOf(dir, app, NEW)).toEqual({ kind: 'none' });
      stopAsked(dir, NEW); // SIGTERM, then SIGKILL before its job was over: it never says how it ended
    }
    expect(startOf(dir, app, NEW)).toEqual({ kind: 'none' });
    expect(which(app)).toBe(NEW);
  });

  it('a run that ended without saying how (killed, the computer lost power) counts as a crash', () => {
    copies();
    markPending(dir, NEW);
    startOf(dir, app, NEW); // and nothing after it
    startOf(dir, app, NEW);
    expect(startOf(dir, app, NEW)).toEqual({ kind: 'rolledBack', source: NEW });
  });

  it('a manual update takes a release off the skip list', () => {
    copies();
    markPending(dir, NEW);
    startOf(dir, app, NEW); endOf(dir, NEW, 1);
    startOf(dir, app, NEW); endOf(dir, NEW, 1);
    startOf(dir, app, NEW);
    expect(skippedWhy(dir, NEW)).toBeDefined();
    unskip(dir, NEW);
    expect(skippedWhy(dir, NEW)).toBeUndefined();
  });

  it('a release that asks for work once works: no going back after that', () => {
    copies();
    markPending(dir, NEW);
    startOf(dir, app, NEW); endOf(dir, NEW, 1);
    startOf(dir, app, NEW); endOf(dir, NEW, 1);
    markWorking(dir, NEW);
    expect(startOf(dir, app, NEW)).toEqual({ kind: 'none' });
    expect(startOf(dir, app, NEW)).toEqual({ kind: 'none' });
    expect(which(app)).toBe(NEW);
    expect(skippedWhy(dir, NEW)).toBeUndefined();
  });

  it('counts only the pending release’s starts, and says when there is nothing to go back to', () => {
    markPending(dir, NEW);
    expect(startOf(dir, app, OLD)).toEqual({ kind: 'none' });
    expect(startOf(dir, app, undefined)).toEqual({ kind: 'none' });
    startOf(dir, app, NEW); endOf(dir, NEW, 1);
    startOf(dir, app, NEW); endOf(dir, NEW, 1);
    expect(startOf(dir, app, NEW)).toEqual({ kind: 'stuck', source: NEW });
  });
});

describe('the computer’s update lock', () => {
  it('is held by one process at a time, and given back', () => {
    const a = takeLock(dir, { pid: 111, alive: () => true });
    expect(a.ok).toBe(true);
    expect(takeLock(dir, { pid: 222, alive: () => true })).toEqual({ ok: false, holder: 111 });
    if (a.ok) a.release();
    const b = takeLock(dir, { pid: 222, alive: () => true });
    expect(b.ok).toBe(true);
  });

  it('is taken over from a process that has ended, and never from one that is going, however long it has held it', () => {
    let t = 0;
    expect(takeLock(dir, { pid: 111, now: () => t, alive: () => true }).ok).toBe(true);
    expect(takeLock(dir, { pid: 222, now: () => t, alive: (p) => p !== 111 }).ok).toBe(true);
    // A slow install: 222 has held it for an hour, and is still going.
    t = 60 * 60_000;
    expect(takeLock(dir, { pid: 333, now: () => t, alive: () => true })).toEqual({ ok: false, holder: 222 });
  });

  it('two processes that both find a dead holder: only one of them takes it over', () => {
    // 111 died holding it. 222 and 333 both read it and ask whether 111 is going; 333 asks while 222 is between that question and its takeover.
    expect(takeLock(dir, { pid: 111 }).ok).toBe(true);
    let other: ReturnType<typeof takeLock> | undefined;
    const a = takeLock(dir, {
      pid: 222,
      alive: (p) => {
        if (p === 111 && other === undefined) other = takeLock(dir, { pid: 333, alive: (q) => q !== 111 });
        return p !== 111;
      },
    });
    expect(other?.ok).toBe(true);
    expect(a).toEqual({ ok: false, holder: 333 });
    // And the other way round: 333 is between its question and its takeover when 222 asks.
    rmSync(join(dir, 'update.lock'), { force: true });
    expect(takeLock(dir, { pid: 111 }).ok).toBe(true);
    let first: ReturnType<typeof takeLock> | undefined;
    const b = takeLock(dir, {
      pid: 333,
      alive: (p) => {
        if (p === 111 && first === undefined) first = takeLock(dir, { pid: 222, alive: (q) => q !== 111 });
        return p !== 111;
      },
    });
    expect([first?.ok, b.ok].filter(Boolean)).toHaveLength(1);
  });

  it('a holder that is interrupted mid-takeover by another one leaves exactly one holder', () => {
    // 111 died holding it. 222 starts its takeover (holds the takeover file) and 333 arrives then: 333 is refused, not let in.
    expect(takeLock(dir, { pid: 111 }).ok).toBe(true);
    let during: ReturnType<typeof takeLock> | undefined;
    let asks = 0;
    const a = takeLock(dir, {
      pid: 222,
      alive: (p) => {
        // The second question is asked with the takeover file held, just before the dead holder's lock is removed.
        if (p === 111 && ++asks === 2) during = takeLock(dir, { pid: 333, alive: (q) => q !== 111 });
        return p !== 111;
      },
    });
    expect(a.ok).toBe(true);
    expect(during).toEqual({ ok: false, holder: expect.any(Number) });
    expect(takeLock(dir, { pid: 444, alive: () => true })).toEqual({ ok: false, holder: 222 });
  });

  it('is taken again by the process that holds it, and given back when the outer hold ends', () => {
    const outer = takeLock(dir, { pid: 111, alive: () => true });
    const inner = takeLock(dir, { pid: 111, alive: () => true });
    expect(inner.ok).toBe(true);
    if (inner.ok) inner.release();
    expect(takeLock(dir, { pid: 222, alive: () => true })).toEqual({ ok: false, holder: 111 });
    if (outer.ok) outer.release();
    expect(takeLock(dir, { pid: 222, alive: () => true }).ok).toBe(true);
  });

  it('a release by a process that no longer holds it changes nothing', () => {
    const a = takeLock(dir, { pid: 111 });
    // 111 has ended, as far as 222 can see: it takes the lock over.
    const b = takeLock(dir, { pid: 222, alive: (p) => p !== 111 });
    expect(b.ok).toBe(true);
    if (a.ok) a.release();
    expect(takeLock(dir, { pid: 333, alive: () => true })).toEqual({ ok: false, holder: 222 });
  });

  it('a lock made before the computer last started is taken over, even when its process id belongs to a live process now', () => {
    // Made in an earlier boot, 3 days ago, by a process whose id a live process has after the restart.
    writeFileSync(join(dir, 'update.lock'), `${JSON.stringify({ pid: 111, at: Date.now() - 3 * 86_400_000, token: 'old', boot: 'boot-before' })}\n`);
    expect(takeLock(dir, { pid: 222, alive: () => true, boot: () => 'boot-now' }).ok).toBe(true);
    // Made in this boot by a live process: held.
    expect(takeLock(dir, { pid: 333, alive: () => true, boot: () => 'boot-now' })).toEqual({ ok: false, holder: 222 });
  });

  it('a lock from before the restart that holds the asking process’s own id is taken over, not refused', () => {
    writeFileSync(join(dir, 'update.lock'), `${JSON.stringify({ pid: process.pid, at: Date.now() - 86_400_000, token: 'old', boot: 'boot-before' })}\n`);
    expect(takeLock(dir, { boot: () => 'boot-now' }).ok).toBe(true);
  });

  it('a lock of this boot with the asking process’s own id, which it doesn’t hold, is taken over: in a container each start may have the same id', () => {
    writeFileSync(join(dir, 'update.lock'), `${JSON.stringify({ pid: 111, at: Date.now(), token: 'crashed', boot: 'boot-now' })}\n`);
    expect(takeLock(dir, { pid: 111, alive: () => true, boot: () => 'boot-now' }).ok).toBe(true);
  });

  it('a lock with no boot in it (an older runner’s) made before the computer started is taken over; one made after it is held', () => {
    const booted = Date.now() - 60 * 60_000;
    writeFileSync(join(dir, 'update.lock'), `${JSON.stringify({ pid: 111, at: booted - 86_400_000, token: 'old' })}\n`);
    expect(takeLock(dir, { pid: 222, alive: () => true, bootedAt: () => booted }).ok).toBe(true);
    rmSync(join(dir, 'update.lock'));
    writeFileSync(join(dir, 'update.lock'), `${JSON.stringify({ pid: 111, at: booted + 60_000, token: 'new' })}\n`);
    expect(takeLock(dir, { pid: 222, alive: () => true, bootedAt: () => booted })).toEqual({ ok: false, holder: 111 });
  });

  it('a lock whose boot is read another way (an id on one side, a start time on the other) is judged by when it was made, never as another boot by itself', () => {
    const booted = Date.now() - 60 * 60_000;
    const id = 'A1B2C3D4-0000-1111-2222-333344445555';
    const timeBoot = `t${String(booted)}`;
    // Made in this boot by a live process, the boot read as an id; asked by a process that reads it as a time: held. And the other way round.
    writeFileSync(join(dir, 'update.lock'), `${JSON.stringify({ pid: 111, at: booted + 60_000, token: 'id', boot: id })}\n`);
    expect(takeLock(dir, { pid: 222, alive: () => true, boot: () => timeBoot, bootedAt: () => booted })).toEqual({ ok: false, holder: 111 });
    rmSync(join(dir, 'update.lock'));
    writeFileSync(join(dir, 'update.lock'), `${JSON.stringify({ pid: 111, at: booted + 60_000, token: 'time', boot: timeBoot })}\n`);
    expect(takeLock(dir, { pid: 222, alive: () => true, boot: () => id, bootedAt: () => booted })).toEqual({ ok: false, holder: 111 });
    expect(unlock(dir, { alive: () => true, boot: () => id, bootedAt: () => booted, isRunner: () => true })).toEqual({ kind: 'held', holder: 111 });
    // Made before the computer started: taken over, whatever process has its id now.
    rmSync(join(dir, 'update.lock'));
    writeFileSync(join(dir, 'update.lock'), `${JSON.stringify({ pid: 111, at: booted - 86_400_000, token: 'old', boot: id })}\n`);
    expect(takeLock(dir, { pid: 222, alive: () => true, boot: () => timeBoot, bootedAt: () => booted }).ok).toBe(true);
    // When this boot's start can't be read, a live process holds it.
    rmSync(join(dir, 'update.lock'));
    writeFileSync(join(dir, 'update.lock'), `${JSON.stringify({ pid: 111, at: 5, token: 'old', boot: id })}\n`);
    expect(takeLock(dir, { pid: 222, alive: () => true, boot: () => timeBoot, bootedAt: () => Number.NaN })).toEqual({ ok: false, holder: 111 });
  });

  it('a takeover file from before the restart, whose id a live process has now, doesn’t block a takeover', () => {
    writeFileSync(join(dir, 'update.lock'), `${JSON.stringify({ pid: 111, at: 1, token: 'old', boot: 'boot-before' })}\n`);
    writeFileSync(join(dir, 'update.lock.takeover'), `${JSON.stringify({ pid: 112, at: 1, token: 'old2', boot: 'boot-before' })}\n`);
    const old = (Date.now() - 86_400_000) / 1000;
    utimesSync(join(dir, 'update.lock.takeover'), old, old);
    expect(takeLock(dir, { pid: 222, alive: () => true, boot: () => 'boot-now' }).ok).toBe(true);
    expect(existsSync(join(dir, 'update.lock.takeover'))).toBe(false);
  });

  it('a half-written lock left by a crash is removed, but one made meanwhile by another process is put back', () => {
    writeFileSync(join(dir, 'update.lock'), '{"pid":');
    const old = (Date.now() - 86_400_000) / 1000;
    utimesSync(join(dir, 'update.lock'), old, old);
    expect(takeLock(dir, { pid: 222, alive: () => true }).ok).toBe(true);
    expect(JSON.parse(readFileSync(join(dir, 'update.lock'), 'utf8')).pid).toBe(222);
  });

  it('`hoike-runner unlock` removes a lock no runner holds, and leaves one a runner holds', () => {
    expect(unlock(dir, { isRunner: () => true })).toEqual({ kind: 'none' });
    expect(takeLock(dir, { pid: 111, alive: () => true }).ok).toBe(true);
    // 111 is going and is a runner: an update is under way.
    expect(unlock(dir, { alive: () => true, isRunner: () => true })).toEqual({ kind: 'held', holder: 111 });
    expect(existsSync(join(dir, 'update.lock'))).toBe(true);
    // 111 is going, but is some other program now: the lock is left over.
    expect(unlock(dir, { alive: () => true, isRunner: () => false })).toEqual({ kind: 'removed', holder: 111 });
    expect(existsSync(join(dir, 'update.lock'))).toBe(false);
  });

  it('can be waited for', async () => {
    let t = 0;
    const held = takeLock(dir, { pid: 111, now: () => t, alive: () => true });
    let waits = 0;
    const got = await waitForLock(dir, 5_000, async (ms) => { t += ms; if (++waits === 3 && held.ok) held.release(); }, { pid: 222, now: () => t, alive: () => true });
    expect(got.ok).toBe(true);
    expect(waits).toBe(3);
    const none = await waitForLock(dir, 1_000, async (ms) => { t += ms; }, { pid: 333, now: () => t, alive: () => true });
    expect(none).toEqual({ ok: false, holder: 222 });
  });
});
