import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ask, askRunner, take } from './requests.js';

// Asking the runner, through files in a temporary config folder: a command hears "done" only once the runner said it did it.

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'requests-')); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

describe('asking the runner', () => {
  it('is true only once the runner has done it and said so', async () => {
    let looks = 0;
    let got: ReturnType<typeof take> | undefined;
    const answer = await askRunner(dir, 'reload', {
      sleep: async () => {
        // The runner takes it at the command's second look, and says it did it at the third.
        looks++;
        if (looks === 2) got = take(dir);
        if (looks === 3) got?.done?.('reload');
      },
    });
    expect(got?.reload).toBe(true);
    expect(answer).toBe(true);
    expect(looks).toBe(3);
    expect(readdirSync(join(dir, 'run'))).toEqual([]);
  });

  it('a request no runner takes is taken back, and is false', async () => {
    expect(await askRunner(dir, 'restart', { sleep: async () => undefined, waitMs: 1_000 })).toBe(false);
    expect(take(dir)).toMatchObject({ reload: false, restart: false });
  });

  it('a request the runner took and never said it did (it stopped) is false', async () => {
    let looks = 0;
    const answer = await askRunner(dir, 'reload', { sleep: async () => { if (++looks === 1) take(dir); }, waitMs: 500, doneMs: 500 });
    expect(answer).toBe(false);
  });

  it('a request the runner took and says it couldn’t do is false at once, with its reason', async () => {
    let looks = 0;
    const why: string[] = [];
    const answer = await askRunner(dir, 'reload', {
      sleep: async () => { if (++looks === 1) take(dir).failed?.('reload', 'it couldn’t read its config'); },
      failed: (reason) => { why.push(reason); },
    });
    expect(answer).toBe(false);
    expect(looks).toBe(1);
    expect(why).toEqual(['it couldn’t read its config']);
    expect(readdirSync(join(dir, 'run'))).toEqual([]);
  });

  it('two requests of a kind are both taken, and both told', () => {
    const a = ask(dir, 'reload');
    const b = ask(dir, 'reload');
    const got = take(dir);
    expect(got.reload).toBe(true);
    got.done?.('reload');
    expect(readdirSync(join(dir, 'run')).sort()).toEqual([`${a}.done`, `${b}.done`].sort());
  });
});
