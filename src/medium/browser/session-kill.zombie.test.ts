import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { closeAndKill, isDeadState, processRunning, processState } from './session-kill.js';
import { startZombieRig, until, type ZombieRig } from './zombie.testkit.js';

// The kill path against a REAL zombie. The rig (zombie.testkit.ts) starts a stand-in daemon under a parent that never collects its children, as node does as process 1 on
// the pod. No browser is started. The first test shows the premise: the zombie is still found by signal 0, which is what the kill used to ask. The others show what the kill does about it.

const rigs: ZombieRig[] = [];
afterEach(async () => { for (const r of rigs.splice(0)) await r.cleanup(); });
const rig = async (): Promise<ZombieRig> => { const r = await startZombieRig(`zt-${String(process.pid)}-${String(rigs.length)}`); rigs.push(r); return r; };
const killedAndNotCollected = async (r: ZombieRig): Promise<void> => {
  process.kill(r.daemonPid, 'SIGKILL');
  await until('the killed daemon to show as a zombie', async () => isDeadState(await processState(r.daemonPid)));
};

describe('a killed process that nobody collects', () => {
  it('is still there to signal 0, and is not running (the premise, and the check that replaces it)', async () => {
    const r = await rig();
    expect(await processRunning(r.daemonPid)).toBe(true);
    await killedAndNotCollected(r);
    expect(() => process.kill(r.daemonPid, 0)).not.toThrow(); // what `alive` asked, and what made every forced close end `not_killed`
    expect(await processState(r.daemonPid)).toMatch(/^Z/);
    expect(await processRunning(r.daemonPid)).toBe(false);
  });

  it('a daemon that is already a zombie is gone: nothing is run for it (`close` would start a daemon), and its stale pid file is cleared', async () => {
    const r = await rig();
    await killedAndNotCollected(r);
    const result = await closeAndKill({ session: r.session, binary: r.binary, env: r.env, closeTimeoutMs: 2_000 });
    expect(result).toMatchObject({ how: 'gone', killed: [] });
    expect(r.calls()).toEqual([]);
    expect(existsSync(join(r.dir, `${r.session}.pid`))).toBe(false);
  });

  it('a daemon that is killed by the kill path ends `killed`, not `not_killed`, though it stays a zombie', async () => {
    const r = await rig();
    // `close` answers and the daemon stays (as with a dialog open), so it is killed; the parent never collects it.
    const result = await closeAndKill({ session: r.session, binary: r.binary, env: r.env, closeTimeoutMs: 2_000, settleMs: 150 });
    expect(result).toMatchObject({ how: 'killed', killed: [r.daemonPid] });
    expect(result.survivors).toBeUndefined();
    expect(await processState(r.daemonPid)).toMatch(/^Z/); // it really is a zombie now
    expect(r.calls()).toEqual([`--json --session ${r.session} close`]); // the one `close`, and no command after the kill
    expect(existsSync(join(r.dir, `${r.session}.pid`))).toBe(false);
  }, 30_000);
});
