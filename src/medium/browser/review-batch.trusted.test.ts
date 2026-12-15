import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { encodePng } from '../../review/image/raster.js';
import { canvas } from '../../review/image/testkit.js';
import { AgentBrowserDriver } from './agent-browser-driver.js';
import { AgentBrowserCli, AgentBrowserRefusedError, assertReviewBatchCommand, type ExecFn } from './cli.js';
import { runReviewBatch } from './review-batch.js';

// Hoʻike's own review batch has a trusted path that writes its screenshots to its own directory, and nothing an agent sends reaches
// it: a raw `screenshot <path>`, a raw `batch` and a `batch` on a raw-policy CLI are still refused, and the trusted path itself runs only its three commands.

const PNG = encodePng(canvas(20, 10, 2));

/** A fake agent-browser: records every process, answers a batch from its stdin, and writes the file of each screenshot. */
function fakeExec(): { exec: ExecFn; calls: Array<{ args: string[]; input?: string }> } {
  const calls: Array<{ args: string[]; input?: string }> = [];
  const exec: ExecFn = async (_cmd, args, opts) => {
    calls.push({ args, ...(opts?.input !== undefined ? { input: opts.input } : {}) });
    if (args.includes('batch')) {
      const cmds = JSON.parse(opts?.input ?? '[]') as string[][];
      const out: unknown[] = [];
      for (const c of cmds) {
        if (c[0] === 'screenshot') await writeFile(c[1]!, PNG);
        out.push({ command: c, success: true, result: c[0] === 'eval' ? { origin: 'http://x', result: { ran: true } } : null, error: null });
      }
      return { stdout: JSON.stringify(out), exitCode: 0 };
    }
    return { stdout: JSON.stringify({ success: true, data: null, error: null }), exitCode: 0 };
  };
  return { exec, calls };
}

const dir = async (): Promise<string> => mkdtemp(join(tmpdir(), 'hoike-review-'));

describe('assertReviewBatchCommand', () => {
  it('allows exactly an eval of one script, a wait of milliseconds and a screenshot into the batch\'s own directory', async () => {
    const d = await dir();
    expect(() => assertReviewBatchCommand(['eval', '(async function(){ return 1; })()'])).not.toThrow();
    expect(() => assertReviewBatchCommand(['wait', '150'])).not.toThrow();
    expect(() => assertReviewBatchCommand(['screenshot', join(d, 'shot-3.png')])).not.toThrow();
  });

  it('refuses every other verb, flag and path', async () => {
    const d = await dir();
    const refused: string[][] = [
      ['click', '@e1'], ['snapshot'], ['batch'], ['close'], ['cookies', 'set', 'a', 'b'], ['network', 'har', 'start'], ['open', 'https://example.com'], ['set', 'device', 'iPhone 15'], ['chat', 'hi'], ['connect', '9222'],
      ['eval'], ['eval', ''], ['eval', '--stdin'], ['eval', '-b', 'abc'], ['eval', '1+1', 'extra'],
      ['wait'], ['wait', '#selector'], ['wait', '1.5'], ['wait', '123456'], ['wait', '10', 'extra'], ['wait', '--text', 'x'],
      ['screenshot'], ['screenshot', '--annotate', join(d, 'shot-0.png')], ['screenshot', join(d, 'shot-0.png'), '--full'],
      ['screenshot', '/etc/passwd'], ['screenshot', '/tmp/x.png'], ['screenshot', 'shot-0.png'], ['screenshot', join(tmpdir(), 'hoike-review-evil.png')],
      ['screenshot', join(d, 'sub', 'shot-0.png')], ['screenshot', join(d, '..', 'shot-0.png')], ['screenshot', join(d, 'shot-0.jpg')], ['screenshot', join(d, 'other.png')],
      ['screenshot', `${d}/shot-0.png/../../x.png`], ['screenshot', join(tmpdir(), 'elsewhere-abcdef', 'shot-0.png')],
    ];
    for (const c of refused) expect(() => assertReviewBatchCommand(c), c.join(' ')).toThrow(AgentBrowserRefusedError);
  });
});

describe('AgentBrowserCli.reviewBatch', () => {
  for (const policy of ['raw', 'strict'] as const) {
    it(`runs Hoʻike's own commands in one process on a ${policy}-policy CLI, screenshot included`, async () => {
      const f = fakeExec();
      const cli = new AgentBrowserCli({ session: 's1', exec: f.exec, policy, allowEval: true });
      const d = await dir();
      const items = await cli.reviewBatch([['eval', '(function(){})()'], ['wait', '150'], ['screenshot', join(d, 'shot-2.png')]]);
      expect(items.map((i) => i.ok)).toEqual([true, true, true]);
      expect(f.calls).toHaveLength(1);
      expect(f.calls[0]!.args).toEqual(['--json', '--session', 's1', 'batch']);
      expect(JSON.parse(f.calls[0]!.input!)).toHaveLength(3);
    });
  }

  it('refuses a whole batch that holds one command outside its list, before any process starts', async () => {
    const f = fakeExec();
    const cli = new AgentBrowserCli({ session: 's2', exec: f.exec, policy: 'raw' });
    const d = await dir();
    await expect(cli.reviewBatch([['eval', '1'], ['click', '@e1']])).rejects.toBeInstanceOf(AgentBrowserRefusedError);
    await expect(cli.reviewBatch([['screenshot', '/etc/cron.d/x.png']])).rejects.toBeInstanceOf(AgentBrowserRefusedError);
    await expect(cli.reviewBatch([['wait', '10'], ['screenshot', join(d, 'shot-0.png'), '--full']])).rejects.toBeInstanceOf(AgentBrowserRefusedError);
    expect(f.calls).toEqual([]);
    expect(await cli.reviewBatch([])).toEqual([]);
  });

  it('still needs a CLI that may run page script: eval and wait are refused on one built without it', async () => {
    const f = fakeExec();
    const cli = new AgentBrowserCli({ session: 's3', exec: f.exec, allowEval: false });
    const d = await dir();
    await expect(cli.reviewBatch([['eval', '1']])).rejects.toThrow(/page script/);
    await expect(cli.reviewBatch([['wait', '10']])).rejects.toThrow(/page script/);
    // A screenshot alone does not run page script, so it is the one thing it would take.
    expect((await cli.reviewBatch([['screenshot', join(d, 'shot-0.png')]]))[0]!.ok).toBe(true);
    expect(f.calls).toHaveLength(1);
  });
});

describe('what an agent can still not reach', () => {
  it('refuses a screenshot to a path, and a batch, through raw: on a raw-policy CLI and through a driver\'s raw capability', async () => {
    const f = fakeExec();
    const raw = new AgentBrowserCli({ session: 's4', exec: f.exec, policy: 'raw' });
    const d = await dir();
    // The exact refusal the integration test hit: batch applies the raw list to every command it holds.
    await expect(raw.batch([['screenshot', join(d, 'shot-0.png')]])).rejects.toThrow(/raw screenshot cannot write to a path/);
    await expect(raw.run(['screenshot', join(d, 'shot-0.png')])).rejects.toThrow(/raw screenshot cannot write to a path/);
    await expect(raw.run(['batch', '["screenshot"]'])).rejects.toThrow(/'batch' command is not available through raw/);
    await expect(raw.batch([['batch']])).rejects.toBeInstanceOf(AgentBrowserRefusedError);
    const driver = new AgentBrowserDriver({ cli: raw, rawCli: raw, guardCli: raw });
    await expect(driver.raw!(['screenshot', join(d, 'shot-0.png')])).rejects.toThrow(/cannot write to a path/);
    await expect(driver.raw!(['batch'])).rejects.toThrow(/not available through raw/);
    await expect(driver.raw!(['network', 'har', 'start'])).rejects.toThrow(/har/);
    expect(f.calls).toEqual([]); // nothing was spawned for any of them
  });

  it('keeps the strict typed CLI as it was: no batch screenshot to a path of the caller\'s choosing, no eval where eval is not allowed', async () => {
    const f = fakeExec();
    const strict = new AgentBrowserCli({ session: 's5', exec: f.exec, allowEval: false });
    await expect(strict.batch([['eval', '1+1']])).rejects.toThrow(/page script/);
    await expect(strict.batch([['inspect']])).rejects.toBeInstanceOf(AgentBrowserRefusedError);
    expect(f.calls).toEqual([]);
  });
});

describe('the review batch through the driver', () => {
  it('captures on a driver whose every CLI has the raw policy (what the integration test built, and failed on), and on one built the production way', async () => {
    for (const production of [false, true]) {
      const f = fakeExec();
      const raw = new AgentBrowserCli({ session: 's6', exec: f.exec, policy: 'raw' });
      const strict = new AgentBrowserCli({ session: 's6', exec: f.exec, allowEval: false });
      const guard = new AgentBrowserCli({ session: 's6', exec: f.exec, allowEval: true });
      const driver = production ? new AgentBrowserDriver({ cli: strict, rawCli: raw, guardCli: guard }) : new AgentBrowserDriver({ cli: raw, rawCli: raw, guardCli: raw });
      const out = await driver.reviewBatch([{ kind: 'eval', script: '(function(){})()' }, { kind: 'wait', ms: 120 }, { kind: 'screenshot' }]);
      expect(out.map((r) => r.ok), production ? 'production' : 'raw').toEqual([true, true, true]);
      expect(out[2]).toMatchObject({ ok: true, image: { contentType: 'image/png', width: 40, height: 20 } });
      expect(f.calls.filter((c) => c.args.includes('batch'))).toHaveLength(1);
    }
  });

  it('runReviewBatch prefers the CLI\'s trusted path to its public batch', async () => {
    const seen: string[] = [];
    const cli = {
      run: async () => { throw new Error('not used'); },
      batch: async () => { seen.push('batch'); return []; },
      reviewBatch: async (c: string[][]) => { seen.push('reviewBatch'); return c.map(() => ({ ok: true as const, data: null })); },
    };
    const out = await runReviewBatch(cli as never, [{ kind: 'wait', ms: 5 }]);
    expect(seen).toEqual(['reviewBatch']);
    expect(out).toEqual([{ ok: true }]);
  });
});
