import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ReviewBatchOptions, ReviewCommand, ReviewCommandResult, ScreenshotImage } from '../../core/driver.js';
import type { CliRunner } from './cli.js';

// A review capture's page programs, pauses and screenshots in ONE agent-browser process. Measured on the pod's Chrome
// image (Debian chromium, two CPUs): starting a process costs about 170 to 230 ms and a command inside a batch a few ms, so a scroll, a wait and a
// screenshot per segment go together. The commands travel on standard input as a JSON array (`batch`), so a 700 KiB measurement bundle does not meet
// Linux's 128 KiB limit on one argument (`eval -b` with the bundle fails there; the batch does not).

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

function pngDims(b: Uint8Array): { width: number; height: number } | undefined {
  if (b.length < 24 || PNG_SIGNATURE.some((v, i) => b[i] !== v)) return undefined;
  const view = new DataView(b.buffer, b.byteOffset, b.byteLength);
  return { width: view.getUint32(16), height: view.getUint32(20) };
}

/** The `eval` answer is `{ origin, result }`; the page program's value is `result`. */
function evalValue(data: unknown): unknown {
  if (data !== null && typeof data === 'object' && 'result' in data) return (data as { result: unknown }).result;
  return data;
}

/**
 * Runs `commands` in order and answers one result per command. A command that fails does not stop the ones after it. Without `reviewBatch` or `batch` on the CLI the
 * commands run one after another (slower, same answers); an `eval` bigger than a command-line argument may hold then fails with that command's error.
 */
export async function runReviewBatch(cli: CliRunner, commands: readonly ReviewCommand[], opts?: ReviewBatchOptions): Promise<ReviewCommandResult[]> {
  if (commands.length === 0) return [];
  const dir = await mkdtemp(join(tmpdir(), 'hoike-review-'));
  try {
    const shots = new Map<number, string>();
    const argv = commands.map((c, i): string[] => {
      if (c.kind === 'eval') return ['eval', c.script];
      if (c.kind === 'wait') return ['wait', String(Math.max(0, Math.min(10_000, Math.round(c.ms))))];
      const path = join(dir, `shot-${String(i)}.png`);
      shots.set(i, path);
      return ['screenshot', path];
    });
    let items: Array<{ ok: true; data: unknown } | { ok: false; error: string }>;
    // The trusted path first: the CLI's own review batch (it takes a screenshot to a file, which the raw list refuses). A CLI without it (a test's fake) uses `batch`.
    if (cli.reviewBatch !== undefined) items = await cli.reviewBatch(argv, opts);
    else if (cli.batch !== undefined) items = await cli.batch(argv);
    else {
      items = [];
      for (const a of argv) {
        try {
          items.push({ ok: true, data: await cli.run(a) });
        } catch (err) {
          items.push({ ok: false, error: err instanceof Error ? err.message : String(err) });
        }
      }
    }
    const out: ReviewCommandResult[] = [];
    for (let i = 0; i < commands.length; i++) {
      const item = items[i];
      if (item === undefined) {
        out.push({ ok: false, error: 'the browser did not answer this command' });
        continue;
      }
      if (!item.ok) {
        out.push({ ok: false, error: item.error.slice(0, 500) });
        continue;
      }
      const c = commands[i]!;
      if (c.kind === 'eval') out.push({ ok: true, value: evalValue(item.data) });
      else if (c.kind === 'wait') out.push({ ok: true });
      else {
        try {
          const bytes = new Uint8Array(await readFile(shots.get(i)!));
          const dims = pngDims(bytes);
          const image: ScreenshotImage = { bytes, contentType: 'image/png', ...(dims ?? {}) };
          out.push({ ok: true, image });
        } catch (err) {
          out.push({ ok: false, error: `the screenshot was not written: ${err instanceof Error ? err.message : String(err)}`.slice(0, 500) });
        }
      }
    }
    return out;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
