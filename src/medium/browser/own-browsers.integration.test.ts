import { spawn, type ChildProcess } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { AB_BIN, privateAgentBrowserEnv, sleep } from './real-chrome.testkit.js';
import { sweepBrowsers } from './own-browsers.js';
import { isDeadState, listProcesses, treeTopDown } from './session-kill.js';

// No browser outlives its runner: a small runner in a process of its own, with a real daemon and Chrome, ended every way there is.
//   HOIKE_AB_BIN=<agent-browser 0.45.1> npx vitest run src/medium/browser/own-browsers.integration.test.ts
const CHILD = fileURLToPath(new URL('./own-browsers.child.testkit.ts', import.meta.url));
const TSX = fileURLToPath(new URL('../../../../../node_modules/.bin/tsx', import.meta.url));

describe.skipIf(!AB_BIN)('the browsers of a runner that ends', () => {
  const priv = privateAgentBrowserEnv();
  const made: ChildProcess[] = [];
  afterAll(async () => { for (const p of made) p.kill('SIGKILL'); await sweepBrowsers(priv.dir); priv.cleanup(); }, 60_000);

  let n = 0;
  const runner = async (mode: string, more: NodeJS.ProcessEnv = {}) => {
    const p = spawn(TSX, [CHILD, mode, AB_BIN!, `own-${String(++n)}`], { env: { ...priv.env, ...more }, stdio: ['ignore', 'pipe', 'inherit'] });
    made.push(p);
    let out = '';
    p.stdout!.on('data', (d: Buffer) => { out += d.toString(); });
    const ended = new Promise<number | null>((r) => p.once('exit', (code) => r(code)));
    const until = async (what: RegExp): Promise<RegExpExecArray> => {
      for (let i = 0; i < 400; i++) { const m = what.exec(out); if (m !== null) return m; await sleep(100); }
      throw new Error(`the small runner never said ${String(what)}: ${out}`);
    };
    const dir = (await until(/ready (.*)\n/))[1]!;
    const daemons = mode === 'exits' ? [] : readdirSync(dir).filter((f) => f.endsWith('.pid')).map((f) => Number(readFileSync(join(dir, f), 'utf8')));
    const all = await listProcesses();
    const pids = daemons.flatMap((d) => treeTopDown(d, all)).map((x) => x.pid);
    const owner = mode === 'exits' ? p.pid! : (JSON.parse(readFileSync(join(dir, 'owner.json'), 'utf8')) as { pid: number }).pid;
    return { owner, dir, pids, ended, until };
  };
  const left = async (pids: number[]): Promise<number[]> => (await listProcesses()).filter((p) => pids.includes(p.pid) && !isDeadState(p.state)).map((p) => p.pid);
  const goneSoon = async (pids: number[]): Promise<number[]> => { let l = await left(pids); for (let i = 0; i < 50 && l.length > 0; i++) { await sleep(100); l = await left(pids); } return l; };

  it.each(['SIGTERM', 'SIGINT', 'SIGHUP'] as const)('%s: it winds down, and its daemon and Chrome are gone', async (sig) => {
    const r = await runner('orderly');
    expect(r.pids.length).toBeGreaterThan(2);
    process.kill(r.owner, sig);
    await r.ended;
    expect(await left(r.pids)).toEqual([]);
    expect(readdirSync(priv.dir)).toEqual([]);
  }, 60_000);

  it('a runner that hangs ends them at the second signal', async () => {
    const r = await runner('hangs');
    process.kill(r.owner, 'SIGTERM');
    await r.until(/asked/);
    process.kill(r.owner, 'SIGTERM');
    expect(await r.ended).toBe(143);
    expect(await left(r.pids)).toEqual([]);
  }, 60_000);

  it('a runner that was killed leaves them, and the next one ends them as it starts', async () => {
    const r = await runner('orderly');
    process.kill(r.owner, 'SIGKILL');
    await r.ended;
    await sleep(300);
    expect((await left(r.pids)).length).toBeGreaterThan(2);
    const next = await runner('orderly');
    await next.until(/left running/);
    expect(await left(r.pids)).toEqual([]);
    expect((await left(next.pids)).length).toBeGreaterThan(2);
    process.kill(next.owner, 'SIGTERM');
    await next.ended;
  }, 90_000);

  it('a runner that exits at once asks its daemon to end, and one with no runner ends by itself when nothing is asked of it', async () => {
    const exits = await runner('exits');
    expect(await exits.ended).toBe(3);
    const quiet = await runner('orderly', { AGENT_BROWSER_IDLE_TIMEOUT_MS: '1500' });
    expect(await goneSoon(quiet.pids)).toEqual([]);
    process.kill(quiet.owner, 'SIGTERM');
    await quiet.ended;
    for (let i = 0; i < 50 && (await listProcesses()).some((p) => p.command.includes('own-') && p.command.includes(priv.dir)); i++) await sleep(100);
    await sweepBrowsers(priv.dir);
    expect(readdirSync(priv.dir)).toEqual([]);
  }, 90_000);
});
