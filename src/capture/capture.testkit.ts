import { execFileSync } from 'node:child_process';
import { build } from 'esbuild';
import { copyFileSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { RequestGuardSpec } from '../core/driver.js';
import { createAgentBrowserDriver, type AgentBrowserDriver } from '../medium/browser/agent-browser-driver.js';
import { AB_BIN, closeBrowser, privateAgentBrowserEnv, probeServer, sleep } from '../medium/browser/real-chrome.testkit.js';
import { WASM } from './assets.js';
import { startCapture, type Capture, type CaptureOptions, type CapturedFrame, type CaptureState, type FrameEntry, type Recording, type RecordingIndex } from './index.js';
import { decode, loadJpeg, type Picture } from './pixels.js';

// A real browser and the real worker, for the capture's integration tests.

export const SECRET = 'hunter2-Tr0ub4dor';

/** The worker as the bundle ships it: one file, and its WebAssembly beside it. */
export async function buildWorker(dir: string): Promise<URL> {
  const file = join(dir, 'capture-worker.mjs');
  await build({
    entryPoints: [join(import.meta.dirname, 'worker.ts')], outfile: file, bundle: true, format: 'esm', platform: 'node', target: 'node22', logLevel: 'error',
    banner: { js: "import { createRequire as __hoikeRequire } from 'node:module'; const require = __hoikeRequire(import.meta.url);" },
  });
  for (const { from, name } of Object.values(WASM)) copyFileSync(createRequire(import.meta.url).resolve(from), join(dir, name));
  return pathToFileURL(file);
}

export interface Filmed { frames: CapturedFrame[]; states: CaptureState[]; capture: Capture }

export interface Studio {
  driver: AgentBrowserDriver;
  /** The pages, at an address of this computer, and the same ones at an address that is another site to the browser. */
  origin: string; otherSite: string;
  dir: string;
  daemon: { session: string; dir: string };
  film(opts?: Partial<CaptureOptions>): Promise<Filmed>;
  run(js: string): Promise<unknown>;
  close(): Promise<void>;
}

export async function studio(pages: Record<string, string>, opts: { guarded?: boolean } = {}): Promise<Studio> {
  await loadJpeg();
  const priv = privateAgentBrowserEnv();
  const dir = mkdtempSync(join(tmpdir(), 'hoike-capture-'));
  const session = `cap-${String(process.pid)}-${String(Date.now())}`;
  const server = await probeServer(pages);
  const requestGuard: RequestGuardSpec = { origins: [server.origin], blockUnsafe: true, blockEveryPath: true, allowUnsafePaths: [], deniedProcedures: [], deniedPaths: [] };
  const driver = createAgentBrowserDriver(session, { binary: AB_BIN!, env: priv.env, ...(opts.guarded === true ? { requestGuard } : {}) });
  const worker = await buildWorker(dir);
  const films: Capture[] = [];
  await driver.open('about:blank');
  if (opts.guarded === true) await driver.guardRequests(requestGuard);
  return {
    driver, dir, origin: server.origin, otherSite: server.origin.replace('127.0.0.1', 'localhost'), daemon: { session, dir: priv.dir },
    async film(more = {}) {
      const [frames, states]: [CapturedFrame[], CaptureState[]] = [[], []];
      const capture = await startCapture({ watchFront: (...told) => driver.watchFront!(...told), secrets: [SECRET], dir, fps: 5, maxBytes: 50_000_000, worker, onFrame: (f) => frames.push(f), onState: (s) => states.push(s), ...more });
      films.push(capture);
      capture.live(true);
      return { frames, states, capture };
    },
    run: async (js) => (await driver.evalScript(js)).value,
    async close() {
      for (const f of films) await f.discard();
      await closeBrowser(driver, { session, dir: priv.dir });
      await server.close();
      rmSync(dir, { recursive: true, force: true });
      priv.cleanup();
    },
  };
}

export async function until(what: () => boolean | Promise<boolean>, ms = 15_000): Promise<void> {
  for (const end = Date.now() + ms; !await what();) {
    if (Date.now() > end) throw new Error(`waited ${String(ms)} ms in vain for ${what.toString().slice(0, 120)}`);
    await sleep(30);
  }
}

/** The secret is drawn in pure magenta, and nothing else is: how many pixels of a picture could be it. */
export function magenta({ data }: Picture): number {
  let n = 0;
  for (let i = 0; i < data.length; i += 4) if (data[i]! > 150 && data[i + 2]! > 150 && data[i + 1]! < 110) n++;
  return n;
}
/** A few pixels are what JPEG makes of a colour next to another. */
export const SOME = 5;

export const pictureOf = (f: Pick<CapturedFrame, 'jpeg'>): Promise<Picture> => decode(f.jpeg);

/** The recording as the server will find it, read with the system's own `tar`. */
export function unpack({ path }: Pick<Recording, 'path'>): { index: RecordingIndex; frames: Array<FrameEntry & { jpeg: Uint8Array }> } {
  const dir = mkdtempSync(join(tmpdir(), 'hoike-unpack-'));
  try {
    execFileSync('tar', ['-xf', path, '-C', dir]);
    const index = JSON.parse(readFileSync(join(dir, 'index.json'), 'utf8')) as RecordingIndex;
    return { index, frames: index.frames.map((f) => ({ ...f, jpeg: new Uint8Array(readFileSync(join(dir, f.file))) })) };
  } finally { rmSync(dir, { recursive: true, force: true }); }
}
