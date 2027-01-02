import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { startCapture, type Capture } from './index.js';

// What the capture says of a worker that breaks: what it was, and never what a page could have put in the words.

describe('a capture whose worker breaks', () => {
  let dir = '';
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'hoike-broken-')); });
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); });
  const start = (code: string | undefined): Promise<Capture> => {
    const file = join(dir, 'w.mjs');
    if (code !== undefined) writeFileSync(file, `import { parentPort as port } from 'node:worker_threads';\n${code}`);
    return startCapture({ watchFront: () => ({ again: () => undefined, stop: () => undefined }), secrets: [], dir, fps: 5, maxBytes: 1_000_000, worker: pathToFileURL(file) });
  };

  it('before it starts: the error says what it was', async () => {
    await expect(start(undefined)).rejects.toThrow(/the capture could not start: .*code (ERR_)?MODULE_NOT_FOUND/);
    await expect(start(`port.on('message', () => { throw new Error('no such codec'); });`)).rejects.toThrow('the capture could not start: Error: no such codec');
    await expect(start(`port.on('message', () => process.exit(3));`)).rejects.toThrow('the capture could not start: its worker ended by itself (code 3)');
  });

  it('while it films: there is no recording, and the error’s own words are left out', async () => {
    const capture = await start(`port.on('message', (m) => { if (m.kind === 'start') port.postMessage({ kind: 'ready' }); if (m.kind === 'mark') throw new TypeError('the page says hunter2'); });`);
    expect(capture.failed).toBeUndefined();
    capture.mark(0);
    await expect.poll(() => capture.failed).toBe('its worker broke: TypeError');
    expect(await capture.stop()).toBeUndefined();
  });

  it('one that says it is done says why there is nothing, when something broke', async () => {
    const done = (more: string) => `port.on('message', (m) => { if (m.kind === 'start') port.postMessage({ kind: 'ready' }); if (m.kind === 'stop') { port.postMessage({ kind: 'done', recording: undefined${more} }); port.close(); } });`;
    const full = await start(done(`, why: 'its file could not be written: ENOSPC'`));
    expect([await full.stop(), full.failed]).toEqual([undefined, 'its file could not be written: ENOSPC']);
    const empty = await start(done(''));
    expect([await empty.stop(), empty.failed]).toEqual([undefined, undefined]);
  });
});
