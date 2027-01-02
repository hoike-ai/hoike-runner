// When a frame of the page may be sent or recorded. A picture is drawn at one moment and the page is read at others, so one read says nothing of what was drawn between two.
// A frame goes only when a read of the page ended before it was drawn, and that read and every one since is clean, with the secret fields where they were. A read ends only once the page
// as it was read has gone to the screen (`hoikeDrawn`), since the browser may go on showing what was there before. Each read also takes
// what the observer in the page saw change since the read before it (`observer-script.ts`), so text that came and went between two reads is known too. Anything else holds.

/** In CSS pixels of the screen, as the browser shows the page. */
export interface Box { x: number; y: number; width: number; height: number }

export type HoldReason =
  /** The page, or what changed in it since the last read, shows a secret. */
  | 'secret_shown'
  /** The browser refused the read, or its answer makes no sense. */
  | 'read_failed'
  | 'read_timed_out'
  /** What changed in a part of the page since the last read can't be known: a document went, or has only just come. */
  | 'observer_lost'
  /** It is not known which tab the browser is on, or that tab is none of the app's. */
  | 'unknown_target'
  /** A secret field moved, if only for a moment, or one came. */
  | 'boxes_moved'
  /** What the browser shows may be from before the read: it is drawing something else, or has not drawn yet. */
  | 'not_drawn'
  /** No read ended before the frame was drawn, or none began after it. */
  | 'no_read_around';

export type Read = { from: number; to: number } & ({ clean: true; boxes: readonly Box[] } | { clean: false; why: HoldReason });
export type Verdict = { send: true; boxes: readonly Box[] } | { send: false; why: HoldReason };

/** A frame's time is when the browser drew it, and a page may have changed a moment before that. */
export const DRAW_MARGIN_MS = 60;
/** More than are made while one frame waits. A frame older than all of them is held. */
const KEPT = 64;

const place = (boxes: readonly Box[]): string => JSON.stringify(boxes.map((b) => [b.x, b.y, b.width, b.height].map((n) => Math.round(n * 10))));

/** One tab, with one set of secrets. Another tab, other secrets or a sign-in that ended start a new one. */
export class ReadLog {
  private readonly reads: Read[] = [];

  add(read: Read): void {
    this.reads.push(read);
    if (this.reads.length > KEPT) this.reads.shift();
  }

  /** `drawnAt`: when the browser drew the frame, in ms since 1970, as the reads' times are. */
  verdict(drawnAt: number): Verdict {
    let first = this.reads.length - 1;
    while (first >= 0 && this.reads[first]!.to > drawnAt - DRAW_MARGIN_MS) first--;
    const last = this.reads.at(-1);
    if (first < 0 || last === undefined || last.from < drawnAt) return { send: false, why: 'no_read_around' };
    let boxes: readonly Box[] | undefined;
    for (const read of this.reads.slice(first)) {
      if (!read.clean) return { send: false, why: read.why };
      if (boxes !== undefined && place(read.boxes) !== place(boxes)) return { send: false, why: 'boxes_moved' };
      boxes = read.boxes;
    }
    return { send: true, boxes: boxes! };
  }
}
