import { writeFile } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';
import { encodePng } from '../../review/image/raster.js';
import { canvas } from '../../review/image/testkit.js';
import type { BatchItem, CliRunner } from './cli.js';
import { runReviewBatch } from './review-batch.js';

// A review capture's commands go to agent-browser in one process.

const PNG = encodePng(canvas(20, 10, 2));

function batchCli(answer: (argv: string[]) => Promise<BatchItem> | BatchItem): CliRunner & { seen: string[][][] } {
  const seen: string[][][] = [];
  return {
    seen,
    run: async () => { throw new Error('run is not used when batch is there'); },
    batch: async (commands) => {
      seen.push(commands);
      const out: BatchItem[] = [];
      for (const c of commands) out.push(await answer(c));
      return out;
    },
  };
}

describe('runReviewBatch', () => {
  it('sends every command in one batch, in order, and answers one result each', async () => {
    const cli = batchCli(async (argv) => {
      if (argv[0] === 'screenshot') { await writeFile(argv[1]!, PNG); return { ok: true, data: { path: argv[1] } }; }
      if (argv[0] === 'eval') return { ok: true, data: { origin: 'http://x', result: { answer: argv[1]!.length } } };
      return { ok: true, data: null };
    });
    const out = await runReviewBatch(cli, [{ kind: 'eval', script: 'abc' }, { kind: 'wait', ms: 150 }, { kind: 'screenshot' }, { kind: 'eval', script: 'abcdef' }]);
    expect(cli.seen).toHaveLength(1);
    expect(cli.seen[0]!.map((a) => a[0])).toEqual(['eval', 'wait', 'screenshot', 'eval']);
    expect(cli.seen[0]![1]).toEqual(['wait', '150']);
    expect(out).toHaveLength(4);
    expect(out[0]).toEqual({ ok: true, value: { answer: 3 } });
    expect(out[1]).toEqual({ ok: true });
    expect(out[2]).toMatchObject({ ok: true, image: { contentType: 'image/png', width: 40, height: 20 } });
    expect(out[3]).toEqual({ ok: true, value: { answer: 6 } });
  });

  it('answers a command that failed with its error and goes on with the rest', async () => {
    const cli = batchCli((argv) => (argv[0] === 'eval' ? { ok: false, error: 'the page threw '.repeat(80) } : { ok: true, data: null }));
    const out = await runReviewBatch(cli, [{ kind: 'eval', script: 'x' }, { kind: 'wait', ms: 1 }]);
    expect(out[0]).toMatchObject({ ok: false });
    expect((out[0] as { error: string }).error.length).toBeLessThanOrEqual(500);
    expect(out[1]).toEqual({ ok: true });
  });

  it('says so when a screenshot was not written, and when the browser answers fewer results than commands', async () => {
    const out = await runReviewBatch(batchCli(() => ({ ok: true, data: null })), [{ kind: 'screenshot' }]);
    expect(out[0]).toMatchObject({ ok: false });
    expect((out[0] as { error: string }).error).toMatch(/not written/);
    const short: CliRunner = { run: async <T>() => null as T, batch: async () => [{ ok: true, data: null }] };
    const two = await runReviewBatch(short, [{ kind: 'wait', ms: 1 }, { kind: 'wait', ms: 1 }]);
    expect(two[1]).toEqual({ ok: false, error: 'the browser did not answer this command' });
  });

  it('clamps a wait and runs one command at a time when the CLI has no batch', async () => {
    const calls: string[][] = [];
    const cli: CliRunner = {
      run: async <T>(argv: string[]): Promise<T> => {
        calls.push(argv);
        if (argv[0] === 'eval' && argv[1] === 'bad') throw new Error('nope');
        return { result: 7 } as T;
      },
    };
    const out = await runReviewBatch(cli, [{ kind: 'wait', ms: 99_999 }, { kind: 'eval', script: 'ok' }, { kind: 'eval', script: 'bad' }]);
    expect(calls[0]).toEqual(['wait', '10000']);
    expect(out[1]).toEqual({ ok: true, value: 7 });
    expect(out[2]).toEqual({ ok: false, error: 'nope' });
  });

  it('answers nothing for no commands', async () => {
    expect(await runReviewBatch(batchCli(() => ({ ok: true, data: null })), [])).toEqual([]);
  });
});
