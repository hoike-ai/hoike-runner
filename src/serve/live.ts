import type { Capture, CapturedFrame, CaptureState } from '../capture/index.js';
import type { FrameHeaders, LiveResponse } from '../contract/index.js';
import { KeyRefused, RequestRefused } from './client.js';

// A run as it goes, for whoever watches it in Hoʻike. For the whole job the runner keeps one question open: does somebody? While the answer is yes, each scrubbed picture goes up, one at a
// time, and a newer one takes the place of one that waits. Nothing here is tried again for its own sake, fails a run or holds it up: a picture that doesn't get there is let go.

/** What is said of a run: what its film says, or `none`, when there is no picture to show: it can't be filmed, or the picture is too large to send. */
export type LiveState = FrameHeaders['x-hoike-frame-state'];
/** `picture` is there when `state` is `shown`, and only then. */
export interface LiveMessage { seq: number; at: number; state: LiveState; picture?: Uint8Array }

/** Hoʻike's half, for one job (`RunnerClient.live`, `.frame`). */
export interface LiveLink {
  /** Held open until the answer is not `watching`, or for a while. */
  ask(watching: boolean, signal: AbortSignal): Promise<LiveResponse>;
  send(message: LiveMessage, signal: AbortSignal): Promise<LiveResponse>;
}

export interface Live {
  /** For `CaptureOptions`: each scrubbed picture, and what may be shown. */
  onFrame(frame: CapturedFrame): void;
  onState(state: CaptureState): void;
  /** The film runs: from now on it is asked for its newest picture when somebody begins to watch. Undefined: there is none, so there is nothing to show. */
  film(capture: Pick<Capture, 'live' | 'newest' | 'state'> | undefined): void;
  stop(): void;
}

/** After an answer that says nothing new too soon, or none: how long until it is asked again. */
const PAUSE_MS = 1_000;

export function startLive(link: LiveLink, { state: first, frameBytes = Infinity, pauseMs = PAUSE_MS }: { /** What is shown before the film runs. Undefined: nothing is said yet. */ state?: CaptureState | undefined; /** A larger picture is not sent. */ frameBytes?: number; pauseMs?: number } = {}): Live {
  const over = new AbortController();
  const { signal } = over;
  let watching = false;
  let capture: Pick<Capture, 'live' | 'newest' | 'state'> | undefined;
  let state: LiveState | undefined = first;
  /** What waits to be sent, in this order. A newer picture takes the place of both. */
  let frame: CapturedFrame | undefined;
  let word: Exclude<LiveState, 'shown'> | undefined;
  /** The picture that went last, or waits: it may come twice, by itself and as the newest. */
  let last: number | undefined;
  let seq = 0;
  let sending = false;
  let again: NodeJS.Timeout | undefined;

  const clear = (): void => { frame = undefined; word = undefined; last = undefined; };
  const show = (f: CapturedFrame): void => {
    if (!watching || f.seq === last) return;
    last = f.seq;
    // The capture has made it as small as it could. Hoʻike would refuse it, and whoever watches is told that there is none rather than left with an old one.
    [frame, word] = f.jpeg.length > frameBytes ? [undefined, 'none'] : [f, undefined];
    void pump();
  };
  /** Chrome sends nothing of a page that stands still, so what there is now is sent without waiting for a change. */
  const refresh = async (): Promise<void> => {
    const asked = state;
    if (asked !== 'sign_in' && capture !== undefined) {
      const newest = await capture.newest().catch(() => undefined);
      // What was said meanwhile counts.
      if (!watching || state !== asked) return;
      if (newest !== undefined) show(newest);
    }
    if (watching && asked !== undefined && asked !== 'shown') { word = asked; void pump(); }
  };
  const watch = (on: boolean): void => {
    if (on === watching || signal.aborted) return;
    watching = on;
    clearTimeout(again);
    clear();
    capture?.live(on);
    if (on) void refresh();
  };
  const stop = (): void => {
    if (signal.aborted) return;
    watch(false);
    over.abort();
  };
  const heard = (answer: LiveResponse): void => { if (answer.state === 'lost') stop(); else watch(answer.watching); };

  async function pump(): Promise<void> {
    if (sending) return;
    sending = true;
    while (watching && (frame !== undefined || word !== undefined)) {
      let message: LiveMessage;
      if (frame !== undefined) {
        message = { seq: ++seq, at: frame.at, state: 'shown', picture: frame.jpeg };
        frame = undefined;
      } else {
        message = { seq: ++seq, at: Date.now(), state: word! };
        word = undefined;
      }
      try {
        heard(await link.send(message, signal));
      } catch {
        // It is let go. A page that stands still sends no other, so what there is then is sent once more in a while, unless something newer goes before.
        clearTimeout(again);
        again = setTimeout(() => { if (watching && !sending) { last = undefined; void refresh(); } }, pauseMs);
        again.unref();
      }
    }
    sending = false;
  }

  const sleep = (ms: number): Promise<void> => new Promise((resolve) => {
    const done = (): void => { clearTimeout(timer); signal.removeEventListener('abort', done); resolve(); };
    const timer = setTimeout(done, ms);
    signal.addEventListener('abort', done, { once: true });
  });
  void (async () => {
    while (!signal.aborted) {
      const [asked, at] = [watching, Date.now()];
      try {
        const answer = await link.ask(asked, signal);
        heard(answer);
        // A Hoʻike that is stopping holds nothing open.
        if (answer.watching === asked && Date.now() - at < pauseMs) await sleep(pauseMs);
      } catch (err) {
        if (err instanceof KeyRefused || err instanceof RequestRefused) { stop(); return; }
        // What was answered is not known, so it starts again from nothing: then the newest picture goes when somebody does watch.
        watch(false);
        await sleep(pauseMs);
      }
    }
  })();

  return {
    onFrame: show,
    onState(now) {
      state = now;
      // Once the page may be shown again the picture says so, and it may be the one that was there before.
      if (now === 'sign_in') frame = undefined;
      last = undefined;
      if (!watching) return;
      if (now === 'shown') { word = undefined; void refresh(); } else { word = now; void pump(); }
    },
    film(started) {
      capture = started;
      state = started?.state ?? 'none';
      last = undefined;
      if (!watching) return;
      capture?.live(true);
      void refresh();
    },
    stop,
  };
}
