import { randomBytes } from 'node:crypto';
import { existsSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import { describeError } from '../serve/describe-error.js';
import type { CameraOptions, CapturedFrame, CaptureState, FromWorker, FrontTab, ToWorker } from './messages.js';
import type { Recording } from './recording.js';

export type { CapturedFrame, CaptureState, FrontTab } from './messages.js';
export { CONTENT_TYPE, type FrameEntry, type Marker, type Recording, type RecordingIndex, type Span } from './recording.js';

// A film of one job's browser: scrubbed frames while somebody watches, and a recording of them all with their times, which the server makes a video of. Nothing here can fail a run: what goes wrong ends the film, and the job goes on.

/** What a driver offers to be filmed by (`BrowserDriver.watchFront`). */
export type WatchFront = (heard: (tab: FrontTab | undefined) => void, drawing?: (on: boolean) => void) => { again(): void; stop(): void };

export interface CaptureOptions {
  /** The browser's driver says which tab is in front, now and whenever it changes. */
  watchFront: WatchFront;
  /** Every secret value the runner holds for this job. */
  secrets: readonly string[];
  /** A folder of the session's own. The recording is a file in it until `discard`. */
  dir: string;
  fps: number;
  maxBytes: number;
  /** A larger picture is made again at a lower quality (`pixels.ts`, `fitted`). One that is too large even so still comes. */
  frameBytes?: number;
  /** A sign-in is going on already. The recording starts when `signIn(false)` says it is over. */
  signingIn?: boolean;
  /** Each scrubbed frame, while `live(true)`. */
  onFrame?: (frame: CapturedFrame) => void;
  onState?: (state: CaptureState) => void;
  /** Seams for tests: the worker's file, and no scrubbing. */
  worker?: URL;
  unscrubbed?: boolean;
}

export interface Capture {
  readonly state: CaptureState;
  /** What broke, for this computer's log: there is no recording because of it. Never words that a page could have put there. Undefined: nothing did. */
  readonly failed?: string | undefined;
  /** Whether frames go to `onFrame`. The recording is made either way. */
  live(on: boolean): void;
  /** The newest scrubbed frame, for one who joins while the page stands still. Undefined: none yet, or a sign-in is going on. */
  newest(): Promise<CapturedFrame | undefined>;
  /** From now until `signIn(false)` nothing of the page is taken. */
  signIn(on: boolean): void;
  /** All the values there are now: a test account was made, a mail was read. */
  setSecrets(values: readonly string[]): void;
  /** A step starts. */
  mark(step: number): void;
  /** Ends the film. Undefined: there is no recording. The file stays until `discard`. */
  stop(): Promise<Recording | undefined>;
  /** Removes the recording's file, and ends the film if it still runs. */
  discard(): Promise<void>;
}

/** How long the worker has to start, and to finish its file. */
const READY_MS = 15_000;
const FINISH_MS = 15_000;
const ANSWER_MS = 2_000;
/** How long agent-browser may take to be on a tab that a page opened. */
const SETTLED_MS = 400;

/** The worker beside this file: in the bundle (`scripts/bundle.mjs`), or as it was compiled. */
function workerFile(): URL {
  const bundled = new URL('./capture-worker.mjs', import.meta.url);
  return existsSync(bundled) ? bundled : new URL('./worker.js', import.meta.url);
}

/** Resolves once the worker is ready. Rejects when it can't start; the job goes on without a film. */
export async function startCapture(opts: CaptureOptions): Promise<Capture> {
  const path = join(opts.dir, `recording-${randomBytes(8).toString('hex')}.tar`);
  const worker = new Worker(opts.worker ?? workerFile(), { env: {}, execArgv: [], stdout: false, stderr: true });
  const remove = (): void => { try { rmSync(path, { force: true }); } catch { /* the folder goes with the session */ } };
  process.once('exit', remove);

  let state: CaptureState = opts.signingIn === true ? 'sign_in' : 'shown';
  let signingIn = opts.signingIn === true;
  let live = false;
  let over = false;
  let started = false;
  let failed: string | undefined;
  let asks = 0;
  let later: NodeJS.Timeout | undefined;
  let watching: ReturnType<WatchFront> | undefined;
  const waiting = new Map<number, (frame: CapturedFrame | undefined) => void>();
  let isReady: () => void;
  let isDone: (recording: Recording | undefined) => void;
  const ready = new Promise<void>((resolve) => { isReady = resolve; });
  const done = new Promise<Recording | undefined>((resolve) => { isDone = resolve; });
  const send = (m: ToWorker): void => { if (!over) worker.postMessage(m); };
  const end = (recording: Recording | undefined, why?: string): void => {
    if (over) return;
    over = true;
    failed = why;
    watching?.stop();
    watching = undefined;
    clearTimeout(later);
    for (const answer of waiting.values()) answer(undefined);
    waiting.clear();
    if (recording === undefined) { remove(); process.removeListener('exit', remove); }
    isDone(recording);
  };
  worker.on('message', (m: FromWorker) => {
    switch (m.kind) {
      case 'ready': isReady(); return;
      // What was on its way when a sign-in began goes nowhere.
      case 'frame': if (live && !signingIn && !over) opts.onFrame?.(m.frame); return;
      case 'state':
        if ((m.state === 'sign_in') !== signingIn || m.state === state) return;
        state = m.state;
        opts.onState?.(state);
        return;
      case 'newest': waiting.get(m.ask)?.(signingIn ? undefined : m.frame); waiting.delete(m.ask); return;
      case 'tabs_changed':
        watching?.again();
        // And once more: agent-browser may not have met the tab yet.
        clearTimeout(later);
        later = setTimeout(() => watching?.again(), SETTLED_MS);
        return;
      // The driver tells of the browser that takes its place, if there is one. It isn't asked: agent-browser would start one to answer.
      case 'lost': clearTimeout(later); return;
      case 'done': end(m.recording, m.why);
    }
  });
  // Before it has started it has seen no page, so its words (a file that isn't there, a module that can't be read) are its own.
  worker.on('error', (err) => end(undefined, started ? `its worker broke: ${err instanceof Error ? err.name : 'error'}` : describeError(err)));
  worker.on('exit', (code) => end(undefined, `its worker ended by itself (code ${String(code)})`));
  worker.stderr.resume(); // what Node itself says of a worker that died may quote the page: nobody reads it

  const within = async <T>(ms: number, what: Promise<T>): Promise<T | 'late'> => {
    let timer: NodeJS.Timeout | undefined;
    try { return await Promise.race([what, new Promise<'late'>((r) => { timer = setTimeout(() => r('late'), ms); })]); } finally { clearTimeout(timer); }
  };

  const options: CameraOptions = { fps: opts.fps, path, maxBytes: opts.maxBytes, signingIn, ...(opts.frameBytes !== undefined ? { frameBytes: opts.frameBytes } : {}), ...(opts.unscrubbed === true ? { unscrubbed: true } : {}) };
  send({ kind: 'start', options, secrets: opts.secrets });
  const begun = await within(READY_MS, Promise.race([ready.then(() => true), done.then(() => false)]));
  if (begun !== true) {
    end(undefined, `its worker was not ready in ${String(READY_MS / 1000)} s`);
    await worker.terminate();
    throw new Error(`the capture could not start: ${failed ?? 'its worker ended'}`);
  }
  started = true;
  watching = opts.watchFront((tab) => send({ kind: 'front', tab }), (on) => send({ kind: 'drawing', on, at: Date.now() }));

  const stop = async (): Promise<Recording | undefined> => {
    send({ kind: 'stop', at: Date.now() });
    const recording = await within(FINISH_MS, done);
    if (recording !== 'late') return recording;
    end(undefined, `it did not finish its file in ${String(FINISH_MS / 1000)} s`);
    await worker.terminate();
    return undefined;
  };
  return {
    get state() { return state; },
    get failed() { return failed; },
    live: (on) => { live = on; send({ kind: 'live', on }); },
    newest: async () => {
      if (over || signingIn) return undefined;
      const ask = ++asks;
      const frame = await within(ANSWER_MS, new Promise<CapturedFrame | undefined>((resolve) => { waiting.set(ask, resolve); send({ kind: 'newest', ask }); }));
      waiting.delete(ask);
      return frame === 'late' ? undefined : frame;
    },
    signIn: (on) => {
      if (on === signingIn) return;
      signingIn = on;
      state = on ? 'sign_in' : 'shown';
      opts.onState?.(state);
      send({ kind: 'sign_in', on, at: Date.now() });
    },
    setSecrets: (values) => send({ kind: 'secrets', values }),
    mark: (step) => send({ kind: 'mark', step, at: Date.now() }),
    stop,
    discard: async () => {
      await stop();
      remove();
      process.removeListener('exit', remove);
    },
  };
}
