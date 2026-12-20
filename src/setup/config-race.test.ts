import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { readConfig } from './files.js';

// Two processes changing runner.json at once (two setups in two projects, or setup beside `stop --product`): each change is made holding the computer's lock, so none is lost.
// Real processes, in a temporary folder.

let home: string;
beforeEach(() => { home = mkdtempSync(join(tmpdir(), 'config-race-')); });
afterEach(() => { rmSync(home, { recursive: true, force: true }); });

const FILES = resolve(__dirname, 'files.ts');
// Node with tsx loaded, resolved from this package: works in the repository and in the standalone public copy.
const run = (script: string) => spawn(process.execPath, ['--import', 'tsx', script], { cwd: __dirname, stdio: ['ignore', 'ignore', 'pipe'] });

/** A process that adds `n` products named `<prefix>-<i>`, one change at a time. */
function writer(dir: string, prefix: string, n: number): Promise<number> {
  const script = join(home, `${prefix}.ts`);
  writeFileSync(script, `
    import { placeOf, writeProduct, setAutoUpdate } from ${JSON.stringify(FILES)};
    const dir = ${JSON.stringify(dir)};
    for (let i = 0; i < ${String(n)}; i++) {
      const product = '${prefix}-' + String(i);
      writeProduct(placeOf(dir, new URL('https://hoike.example.com'), product), { hoike: 'https://hoike.example.com', product, productName: product, app: 'http://localhost:3000', folder: '/p' });
      if (i % 50 === 0) setAutoUpdate(dir, i % 100 === 0);
    }
  `);
  return new Promise((done, fail) => {
    const child = run(script);
    let err = '';
    child.stderr.on('data', (d: Buffer) => { err += d.toString(); });
    child.on('error', fail);
    child.on('exit', (code) => { if (code !== 0) fail(new Error(err)); else done(code); });
  });
}

describe('runner.json changed by two processes at once', () => {
  it('keeps every product both of them added', async () => {
    const dir = join(home, '.config', 'hoike-runner');
    await Promise.all([writer(dir, 'a', 200), writer(dir, 'b', 200)]);
    const products = readConfig(dir)?.products ?? [];
    expect(products).toHaveLength(400);
    expect(new Set(products.map((p) => p.record.product)).size).toBe(400);
  }, 120_000);

  it('agents.json keeps the folders both of them set', async () => {
    const dir = join(home, '.config', 'hoike-runner');
    const agents = (prefix: string): Promise<void> => {
      const script = join(home, `agents-${prefix}.ts`);
      writeFileSync(script, `
        import { setAgentProduct } from ${JSON.stringify(FILES)};
        for (let i = 0; i < 150; i++) setAgentProduct(${JSON.stringify(dir)}, new URL('https://hoike.example.com'), '/p/${prefix}-' + String(i), 'shop');
      `);
      return new Promise((done, fail) => {
        const child = run(script);
        let err = '';
        child.stderr.on('data', (d: Buffer) => { err += d.toString(); });
        child.on('error', fail);
        child.on('exit', (code) => { if (code !== 0) fail(new Error(err)); else done(); });
      });
    };
    await Promise.all([agents('a'), agents('b')]);
    expect(Object.keys(JSON.parse(readFileSync(join(dir, 'agents.json'), 'utf8')) as object)).toHaveLength(300);
  }, 120_000);
});
