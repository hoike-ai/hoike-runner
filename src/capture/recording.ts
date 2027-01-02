import { createHash } from 'node:crypto';
import { closeSync, openSync, rmSync, writeSync } from 'node:fs';
import type { CapturedFrame } from './messages.js';

// The recording of a run: one tar file, written as the run goes, so the runner never holds it whole. It has each scrubbed JPEG in turn and, last, `index.json`, which says when each was
// drawn. The server makes the video of it: a frame stays on screen until the next one's time, and the last until `ms`. Nothing is encoded here.

export const CONTENT_TYPE = 'application/x-tar';

/** Ms from the recording's start. */
export interface Marker { step: number; at: number }
/** `sign_in`: nothing of the page is shown then. `held`: the last clean frame stays. */
export interface Span { kind: 'held' | 'sign_in'; from: number; to: number }
/** `file`: its name in the archive. Frames differ in size when the browser's window did. */
export interface FrameEntry { file: string; at: number; width: number; height: number }
/** `index.json`. */
export interface RecordingIndex { version: 1; ms: number; frames: FrameEntry[]; markers: Marker[]; spans: Span[] }
export interface Recording {
  path: string; bytes: number; sha256: string;
  /** When it starts, on this computer's clock: once no sign-in was going on. */
  startedAt: number;
  ms: number; frames: number;
  /** Of the first frame. */
  width: number; height: number;
  /** It ends before the run does: its size limit, or the connection to the browser, ended it. */
  partial: boolean;
  markers: Marker[]; spans: Span[];
}

const BLOCK = 512;
/** A tar file ends in two empty blocks. */
const END = 2 * BLOCK;
/** More than one frame, marker or span takes in the index, and than the rest of it does, with the two spans that may be open at the end. */
const ENTRY_BYTES = 110;
const INDEX_BYTES = 4 * BLOCK;

const faultOf = (err: unknown): string => String((err as { code?: unknown } | undefined)?.code ?? 'error');
const padded = (bytes: number): number => Math.ceil(bytes / BLOCK) * BLOCK;
const time = (ms: number): number => Math.max(0, Math.round(ms));

/** The header of one file in a tar archive (the `ustar` format). */
function header(name: string, size: number): Buffer {
  const h = Buffer.alloc(BLOCK);
  const octal = (value: number, at: number, length: number): void => { h.write(`${value.toString(8).padStart(length - 1, '0')}\0`, at, 'latin1'); };
  h.write(name, 0, 'latin1');
  octal(0o600, 100, 8);
  octal(0, 108, 8);
  octal(0, 116, 8);
  octal(size, 124, 12);
  octal(0, 136, 12);
  h.write('        ', 148, 'latin1'); // the sum is made with spaces in its own place
  h.write('0', 156, 'latin1');
  h.write('ustar\x0000', 257, 'latin1');
  h.write(`${h.reduce((a, b) => a + b, 0).toString(8).padStart(6, '0')}\0 `, 148, 'latin1');
  return h;
}

export class RecordingFile {
  private readonly fd: number;
  private readonly hash = createHash('sha256');
  private bytes = 0;
  private readonly frames: FrameEntry[] = [];
  private readonly markers: Marker[] = [];
  private readonly spans: Span[] = [];
  /** Where the recording ends before the run: the limit was met, or the file could not be written. */
  private endsAt: number | undefined;
  private broken = false;
  /** Why the file could not be written: the system's code for it. */
  fault: string | undefined;
  private closed = false;

  constructor(private readonly opts: { path: string; maxBytes: number }) {
    this.fd = openSync(opts.path, 'wx', 0o600);
  }

  /** Whether this much more goes in, with the index that is still to come. If not, the recording ends here. */
  private fits(more: number, at: number): boolean {
    if (this.closed || this.endsAt !== undefined) return false;
    const index = INDEX_BYTES + (this.frames.length + this.markers.length + this.spans.length + 1) * ENTRY_BYTES;
    if (this.bytes + more + BLOCK + padded(index) + END <= this.opts.maxBytes) return true;
    this.endsAt = at;
    return false;
  }

  private put(piece: Uint8Array): void {
    for (let at = 0; at < piece.length;) at += writeSync(this.fd, piece, at);
    this.hash.update(piece);
    this.bytes += piece.length;
  }

  private add(name: string, body: Uint8Array): void {
    this.put(header(name, body.length));
    this.put(body);
    this.put(Buffer.alloc(padded(body.length) - body.length));
  }

  /** A clean frame, drawn `at` ms after the start. */
  frame({ jpeg, width, height }: Pick<CapturedFrame, 'jpeg' | 'width' | 'height'>, at: number): void {
    const when = Math.max(time(at), this.frames.at(-1)?.at ?? 0);
    if (!this.fits(BLOCK + padded(jpeg.length), when)) return;
    const file = `frames/${String(this.frames.length + 1).padStart(6, '0')}.jpg`;
    try {
      this.add(file, jpeg);
    } catch (err) { this.broken = true; this.fault = faultOf(err); this.endsAt = when; return; } // half a frame may be in it, so the file is of no use
    this.frames.push({ file, at: when, width, height });
  }

  mark(step: number, at: number): void { if (this.fits(0, time(at))) this.markers.push({ step, at: time(at) }); }
  span(span: Span): void { if (this.fits(0, time(span.to))) this.spans.push({ kind: span.kind, from: time(span.from), to: time(span.to) }); }

  /** Ends the file at `at`. Undefined, and no file: there is nothing to keep. */
  finish(at: number, partial: boolean): Omit<Recording, 'startedAt'> | undefined {
    const [first] = this.frames;
    const ms = Math.max(Math.min(time(at), this.endsAt ?? Infinity), (this.frames.at(-1)?.at ?? 0) + 1);
    if (first === undefined || this.broken) { this.discard(); return undefined; }
    const markers = this.markers.filter((m) => m.at <= ms);
    const spans = this.spans.filter((s) => s.from < ms).map((s) => ({ ...s, to: Math.min(s.to, ms) }));
    const index: RecordingIndex = { version: 1, ms, frames: this.frames, markers, spans };
    try {
      this.add('index.json', Buffer.from(JSON.stringify(index)));
      this.put(Buffer.alloc(END));
    } catch (err) { this.fault = faultOf(err); this.discard(); return undefined; }
    this.close();
    return {
      path: this.opts.path, bytes: this.bytes, sha256: this.hash.digest('hex'), ms, frames: this.frames.length, width: first.width, height: first.height,
      partial: partial || this.endsAt !== undefined, markers, spans,
    };
  }

  discard(): void {
    this.close();
    rmSync(this.opts.path, { force: true });
  }

  private close(): void {
    if (this.closed) return;
    this.closed = true;
    closeSync(this.fd);
  }
}
