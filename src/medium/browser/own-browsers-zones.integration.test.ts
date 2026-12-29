import { spawn } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { AB_BIN, privateAgentBrowserEnv, sleep } from './real-chrome.testkit.js';
import { sweepBrowsers } from './own-browsers.js';
import { isDeadState, listProcesses, treeTopDown } from './session-kill.js';

const CHILD = fileURLToPath(new URL('./own-browsers.child.testkit.ts', import.meta.url));
const TSX = fileURLToPath(new URL('../../../../../node_modules/.bin/tsx', import.meta.url));
describe.skipIf(!AB_BIN)('a runner that starts beside a live one', () => {
  const priv = privateAgentBrowserEnv(); const kids: number[] = [];
  afterAll(async () => { for (const k of kids) try { process.kill(k, 'SIGTERM'); } catch { /* gone */ } await sleep(3000); await sweepBrowsers(priv.dir); priv.cleanup(); }, 30_000);
  const runner = async (tz: string, name: string) => {
    const p = spawn(TSX, [CHILD, 'orderly', AB_BIN!, name], { env: { ...priv.env, TZ: tz }, stdio: ['ignore', 'pipe', 'inherit'] });
    let out = ''; p.stdout!.on('data', (d: Buffer) => { out += d.toString(); });
    for (let i = 0; i < 400 && !/ready .*\n/.test(out); i++) await sleep(100);
    const dir = /ready (.*)\n/.exec(out)![1]!; kids.push((JSON.parse(readFileSync(join(dir, 'owner.json'), 'utf8')) as { pid: number }).pid);
    const d = readdirSync(dir).filter((f) => f.endsWith('.pid')).map((f) => Number(readFileSync(join(dir, f), 'utf8')));
    const all = await listProcesses(); return { out, pids: d.flatMap((x) => treeTopDown(x, all)).map((x) => x.pid) };
  };
  it.each([['America/Chicago', 'America/Chicago'], ['America/Chicago', 'Pacific/Honolulu']])('live runner in %s, new one in %s: the live one keeps its browser', async (a, b) => {
    const n = String(Math.random()).slice(2, 8);
    const live = await runner(a, `l${n}`); const next = await runner(b, `n${n}`);
    const left = (await listProcesses()).filter((p) => live.pids.includes(p.pid) && !isDeadState(p.state)).length;
    expect(next.out).not.toContain('Ended a browser');
    expect(live.pids.length).toBeGreaterThan(2);
    expect(left).toBeGreaterThan(2);
  }, 90_000);
});
