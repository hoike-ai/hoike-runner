import { MAX_RECORDING_SPANS, type JobOf, type NoRecordingReason, type RecordingOutcome, type RecordingSettings } from '../contract/index.js';
import { startCapture, type Capture, type CaptureOptions, type WatchFront } from '../capture/index.js';
import { holdsReference } from '../control/step-schema.js';
import { RecordingNotSent } from './client.js';
import { describeError } from './describe-error.js';
import type { WatchedRun } from '../local/watch.js';
import type { Live } from './live.js';
import type { JobRun } from './serve.js';

// The film of one journey run: the capture (`capture/index.ts`) from the moment its browser is ready until its last step, then one upload. Nothing here fails a run or changes its
// result. What goes wrong is a reason, and the run ends as it would have.

/** How long a run's result waits for its recording in all: the end of the capture, the question where it goes, and the upload. Hoʻike ends a run 60 s after its time limit, and the result has to be there by then. */
export const RECORDING_END_MS = 45_000;

export interface Film {
  /** For `JourneyJobDeps.stepAt`. */
  stepAt(step: number, when: 'started' | 'acted', recorded: boolean): void;
  /** There may be another secret: a mail was read, a session has its tokens. */
  secretsChanged(): void;
  /** Ends the film and sends it. Answers what became of it, and its size. Never throws. */
  finish(): Promise<{ recording: RecordingOutcome; bytes: number }>;
  /** Leaves nothing of it behind, whatever happened. Never throws. */
  discard(): Promise<void>;
}

export interface FilmDeps {
  /** Absent: this browser can't be filmed. */
  watchFront: WatchFront | undefined;
  /** Every secret value that the runner holds for the job now. */
  secrets(): readonly string[];
  /** The job's own folder. */
  dir: string;
  run: Pick<JobRun, 'sendRecording' | 'signal'>;
  /** Shows the film as it goes to whoever watches. */
  live?: Pick<Live, 'onFrame' | 'onState' | 'film'> | undefined;
  /** The run on the page of `start --watch`: every picture goes there, whether or not anybody watches. */
  watch?: WatchedRun | undefined;
  /** This computer's log: why there is no recording. Hoʻike is told only which type of reason it was. */
  log?: ((line: string) => void) | undefined;
  /** Seams for tests. */
  start?: ((o: CaptureOptions) => Promise<Capture>) | undefined;
  endMs?: number | undefined;
}

const none = (reason: NoRecordingReason): { recording: RecordingOutcome; bytes: number } => ({ recording: { kept: false, reason }, bytes: 0 });

/** Starts it once the browser is signed in, so that no sign-in is in it. */
export async function startFilm(job: JobOf<'journey'>, settings: Pick<RecordingSettings, 'fps' | 'maxBytes'> & Partial<Pick<RecordingSettings, 'frameBytes'>>, deps: FilmDeps): Promise<Film> {
  const { run, live, watch } = deps;
  const log = (what: string): void => { deps.log?.(`no recording of this run: ${what}`); };
  if (deps.watchFront === undefined) log('capture_failed: this browser can’t be filmed');
  const capture = deps.watchFront === undefined ? undefined
    : await (deps.start ?? startCapture)({ watchFront: deps.watchFront, secrets: deps.secrets(), dir: deps.dir, fps: settings.fps, maxBytes: settings.maxBytes, ...(settings.frameBytes !== undefined ? { frameBytes: settings.frameBytes } : {}),
      ...(live !== undefined || watch !== undefined ? {
        onFrame: (frame) => { watch?.frame(frame); live?.onFrame(frame); },
        onState: (state) => { watch?.state(state); live?.onState(state); },
      } : {}) }).catch((err: unknown): undefined => { log(`capture_failed: ${describeError(err)}`); return undefined; });
  if (watch === undefined) live?.film(capture);
  else {
    // The page on this computer takes every picture, so whoever watches in Hoʻike may not turn them off.
    watch.state(capture?.state ?? 'none');
    capture?.live(true);
    void capture?.newest().then((frame) => { if (frame !== undefined) watch.frame(frame); }).catch(() => undefined);
    live?.film(capture === undefined ? undefined : { live: () => undefined, newest: () => capture.newest(), get state() { return capture.state; } });
  }
  const { steps } = job.work;

  const send = async (): Promise<{ recording: RecordingOutcome; bytes: number }> => {
    if (capture === undefined) return none('capture_failed');
    const late = AbortSignal.timeout(deps.endMs ?? RECORDING_END_MS);
    let giveUp = (): void => undefined;
    // Whatever the capture or the upload does, the run's result waits no longer.
    const tooLate = new Promise<never>((_, reject) => { giveUp = () => reject(new Error('given up')); late.addEventListener('abort', giveUp, { once: true }); });
    tooLate.catch(() => undefined);
    const over = AbortSignal.any([run.signal, late]);
    let stopped = (): void => undefined;
    try {
      let broke: unknown;
      const made = await Promise.race([capture.stop().catch((err: unknown) => { broke = err; return undefined; }), tooLate]);
      if (broke !== undefined || (made === undefined && capture.failed !== undefined)) {
        log(`capture_failed: ${broke !== undefined ? describeError(broke) : capture.failed!}`);
        return none('capture_failed');
      }
      if (made === undefined) return none('no_pictures');
      if (run.signal.aborted) return none('cancelled');
      if (run.sendRecording === undefined) { log('upload_failed: this runner has no way to send one'); return none('upload_failed'); }
      const recordingId = await Promise.race([
        run.sendRecording(made, over), tooLate,
        new Promise<never>((_, reject) => { stopped = () => reject(new Error('stopped')); run.signal.addEventListener('abort', stopped, { once: true }); }),
      ]);
      const { ms, width, height, markers, spans } = made;
      return { recording: { kept: true, recordingId, ms, width, height, ...(made.partial ? { partial: true as const } : {}), markers, spans: spans.slice(0, MAX_RECORDING_SPANS) }, bytes: made.bytes };
    } catch (err) {
      const reason = run.signal.aborted ? 'cancelled' : late.aborted ? 'upload_timeout' : err instanceof RecordingNotSent ? err.reason : 'upload_failed';
      if (reason !== 'cancelled') log(`${reason}: ${describeError(err)}`);
      return none(reason);
    } finally {
      late.removeEventListener('abort', giveUp);
      run.signal.removeEventListener('abort', stopped);
    }
  };

  let sent: ReturnType<typeof send> | undefined;
  return {
    stepAt(step, when, recorded) {
      if (when === 'started') watch?.step(step);
      if (capture === undefined) return;
      // A step that types a saved secret, or uses a mail's code or link, signs in or signs up: nothing of the page is filmed until it is done.
      if (when === 'acted') { capture.signIn(false); return; }
      if (recorded) capture.mark(step);
      capture.signIn(holdsReference(steps[step]!.event));
    },
    secretsChanged: () => capture?.setSecrets(deps.secrets()),
    // Once: a result that is sent again says the same.
    finish: () => (sent ??= send().catch(() => none('capture_failed'))),
    discard: async () => { await capture?.discard().catch(() => undefined); },
  };
}
