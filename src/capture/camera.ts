import { connectCdp, type Cdp, type CdpMessage } from '../medium/browser/cdp.js';
import type { CapturedFrame, CameraOptions, CaptureState, FromWorker, FrontTab, ToWorker } from './messages.js';
import { PageReader } from './page-reader.js';
import { blackOut, decode, encode, fitted, loadJpeg, sizeOf } from './pixels.js';
import { RecordingFile } from './recording.js';
import { DRAW_MARGIN_MS, ReadLog, type Box } from './rule.js';

// Films the tab the browser is on: what runs in the worker. Chrome draws the frames (`Page.startScreencast`), and sends one only when the page changes. Each is judged by the rule
// (`rule.ts`), its secret fields are blacked, and only then does it go anywhere: to who watches, and into the recording.

const QUALITY = 70;
const MAX_WIDTH = 1280;
/** A phone's screen at pixel ratio 2, and a little more. */
const MAX_HEIGHT = 1800;
/** Without a frame for this long, the page is still: then the last one is asked for again, since Chrome may have drawn a newer one while none was taken. */
const STILL_MS = 250;
/** How soon a page that was held is looked at again. */
const AGAIN_MS = 80;
/** How long Chrome has to draw the page as it stands once it was asked to. Then it is asked again. */
const ASKED_MS = 1_000;
/** Held for less than this is how long any page takes to change, and is neither told nor noted. */
const HELD_MS = 500;

/** More times that the runner drew over the page than there can be while one frame waits. */
const DRAWINGS = 16;

interface Drawn { data: string; at: number; ack: number; deviceWidth: number }

const sleep = (ms: number): Promise<void> => new Promise((r) => { setTimeout(r, ms); });

export class Camera {
  private log = new ReadLog();
  private file: RecordingFile | undefined;
  private cdp: Cdp | undefined;
  private reader: PageReader | undefined;
  private front: FrontTab | undefined;
  /** `front` is not the tab being filmed. */
  private moved = false;
  /** Addresses whose connection ended. A browser is not gone back to: the recording ended there. */
  private readonly over = new Set<string>();
  private lostAt: number | undefined;

  private latest: Drawn | undefined;
  private last: { data: string; boxes: string } | undefined;
  /** Frames since the film was last started: the first is the page as it stood, any more are changes. */
  private since = 0;
  private settled = false;
  /** The page as it stands has not been sent: a frame was held, or none has come yet. Only a frame that goes ends it, since Chrome sends none by itself of a page that stands still. */
  private pending = false;
  /** Until when a frame that was asked for is waited for. */
  private askedUntil = 0;

  /** When the runner had something of its own drawn over the page. Without `to`: it still has. */
  private readonly drawings: Array<{ from: number; to?: number }> = [];

  private newest: CapturedFrame | undefined;
  private seq = 0;
  private live = false;
  private signingIn: boolean;
  private signInFrom: number | undefined;
  private heldFrom: number | undefined;
  private state: CaptureState;
  /** When the recording starts: once no sign-in is going on. */
  private start: number | undefined;
  private stopAt: number | undefined;
  private wake: () => void = () => undefined;
  /** It has started, so it may have seen a page. */
  filming = false;

  constructor(private readonly opts: CameraOptions, private secrets: readonly string[], private readonly tell: (m: FromWorker) => void) {
    this.signingIn = opts.signingIn;
    this.state = opts.signingIn ? 'sign_in' : 'shown';
    if (!opts.signingIn) this.start = Date.now();
  }

  hear(m: Exclude<ToWorker, { kind: 'start' }>): void {
    switch (m.kind) {
      case 'front':
        if (m.tab?.cdpUrl === this.front?.cdpUrl && m.tab?.targetId === this.front?.targetId && this.reader?.session !== undefined) return;
        this.front = m.tab;
        this.moved = true;
        this.forget();
        break;
      case 'secrets':
        this.secrets = m.values;
        this.reader?.setValues(m.values);
        this.forget();
        this.newest = undefined; // judged by the secrets there were
        this.pending = true;
        break;
      case 'sign_in': this.signIn(m.on, m.at); break;
      case 'drawing': this.drawing(m.on, m.at); break;
      case 'live': this.live = m.on; break;
      case 'newest': this.tell({ kind: 'newest', ask: m.ask, frame: this.newest }); return;
      case 'mark': this.file?.mark(m.step, m.at - (this.start ?? m.at)); return;
      case 'stop': this.stopAt = m.at; break;
    }
    this.wake();
  }

  /** Nothing that was read or drawn before now counts. */
  private forget(): void {
    this.log = new ReadLog(); // a new one: a read on its way still goes into the old
    this.latest = undefined;
    this.last = undefined;
  }

  private signIn(on: boolean, at: number): void {
    if (on === this.signingIn) return;
    this.signingIn = on;
    this.forget();
    this.newest = undefined;
    if (on) {
      this.endHold(at);
      this.signInFrom = at;
    } else {
      if (this.start === undefined) this.start = at;
      else if (this.signInFrom !== undefined) this.file?.span({ kind: 'sign_in', from: this.signInFrom - this.start, to: at - this.start });
      this.signInFrom = undefined;
      this.pending = true;
    }
    this.say(on ? 'sign_in' : 'shown');
  }

  private drawing(on: boolean, at: number): void {
    const now = this.drawings.at(-1);
    if (!on) {
      if (now !== undefined) now.to ??= at;
      return;
    }
    this.drawings.push({ from: at });
    if (this.drawings.length > DRAWINGS) this.drawings.shift();
  }

  /**
   * Whether a frame drawn then may show what the runner drew over the page. Such a frame goes nowhere, and nothing is told or noted of it: `held` says that a secret was on the page.
   */
  private drawnOver(at: number): boolean {
    return this.drawings.some(({ from, to }) => at >= from && at < (to ?? Infinity) + DRAW_MARGIN_MS);
  }

  private say(state: CaptureState): void {
    if (state === this.state) return;
    this.state = state;
    this.tell({ kind: 'state', state });
  }

  private hold(at: number): void {
    if (this.signingIn) return;
    this.heldFrom ??= at;
    this.pending = true;
    if (Date.now() - this.heldFrom >= HELD_MS) this.say('held');
  }

  private endHold(at: number): void {
    const from = this.heldFrom;
    this.heldFrom = undefined;
    if (from !== undefined && this.start !== undefined && at - from >= HELD_MS) this.file?.span({ kind: 'held', from: from - this.start, to: at - this.start });
  }

  /** Films until it is told to stop, and answers with the recording. */
  async run(): Promise<void> {
    const { path, maxBytes } = this.opts;
    await loadJpeg();
    this.file = new RecordingFile({ path, maxBytes });
    this.filming = true;
    this.tell({ kind: 'ready' });
    /** What ended the film before it was told to stop. Only its type: its words could quote the page. */
    let broke: string | undefined;
    try {
      while (this.stopAt === undefined) await this.turn();
      if (this.latest !== undefined) await this.take().catch(() => undefined);
    } catch (err) {
      broke = err instanceof Error ? err.name : 'error';
    } finally {
      const end = this.lostAt ?? this.stopAt ?? Date.now();
      this.endHold(end);
      if (this.signInFrom !== undefined && this.start !== undefined) this.file.span({ kind: 'sign_in', from: this.signInFrom - this.start, to: end - this.start });
      const recording = this.start === undefined ? this.file.discard() : this.file.finish(end - this.start, this.lostAt !== undefined || broke !== undefined);
      await this.reader?.detach();
      this.cdp?.end();
      const { fault } = this.file;
      const why = broke !== undefined ? `it broke while filming: ${broke}` : recording === undefined && fault !== undefined ? `its file could not be written: ${fault}` : undefined;
      this.tell({ kind: 'done', recording: recording === undefined || this.start === undefined ? undefined : { ...recording, startedAt: this.start }, ...(why !== undefined ? { why } : {}) });
    }
  }

  private async turn(): Promise<void> {
    if (this.moved) {
      this.moved = false;
      await this.goTo(this.front).catch(() => undefined);
      return;
    }
    if (this.reader?.session === undefined) {
      this.hold(Date.now());
      // A tab that could not be met (the browser's own page, one that is just opening) is tried again.
      if (!await this.wait(STILL_MS * 2)) this.moved = this.front !== undefined;
      return;
    }
    if (this.latest === undefined) {
      if (await this.wait(this.pending ? Math.max(AGAIN_MS, this.askedUntil - Date.now()) : this.settled ? 1_000 : STILL_MS)) return;
      await this.still();
      return;
    }
    const began = Date.now();
    await this.take().catch(() => this.hold(Date.now()));
    await this.wait(1000 / this.opts.fps - (Date.now() - began), true);
  }

  /** Waits for a frame, or for what the runner says. `all`: for the whole time, whatever comes, unless it is to stop. True: woken. */
  private async wait(ms: number, all = false): Promise<boolean> {
    const until = Date.now() + ms;
    for (;;) {
      const left = until - Date.now();
      if (left <= 0) return false;
      const woken = await new Promise<boolean>((resolve) => {
        const timer = setTimeout(() => resolve(false), left);
        this.wake = () => { clearTimeout(timer); resolve(true); };
      });
      this.wake = () => undefined;
      if (woken && (!all || this.stopAt !== undefined)) return true;
    }
  }

  /** No frame has come for a while: has the page a newer one, or is a held one clean by now? */
  private async still(): Promise<void> {
    if (!this.pending && this.settled) return;
    if (this.signingIn || this.drawnOver(Date.now())) return;
    const { log } = this;
    const read = await this.reader!.read();
    log.add(read);
    if (!read.clean && this.opts.unscrubbed !== true) { this.hold(Date.now()); return; }
    await sleep(DRAW_MARGIN_MS + 10);
    this.settled = true;
    await this.roll();
  }

  private async goTo(tab: FrontTab | undefined): Promise<void> {
    await this.stopFilm();
    await this.reader?.detach();
    this.reader = undefined;
    if (tab === undefined || this.over.has(tab.cdpUrl)) return;
    if (this.cdp === undefined || this.cdp.over || this.connectedTo !== tab.cdpUrl) {
      this.cdp?.end();
      this.cdp = await connectCdp(tab.cdpUrl, { event: (m) => this.event(m), lost: () => this.lost(tab.cdpUrl) });
      this.connectedTo = tab.cdpUrl;
      await this.cdp.send('Target.setDiscoverTargets', { discover: true, filter: [{ type: 'page' }] });
      this.lostAt = undefined; // the browser started again, and the recording goes on
    }
    const reader = new PageReader(this.cdp, this.secrets);
    this.reader = reader;
    try {
      await reader.attach(tab.targetId);
    } catch (err) {
      await reader.detach();
      throw err;
    }
    const { log } = this;
    log.add(await reader.read());
    await sleep(DRAW_MARGIN_MS + 10);
    this.pending = true;
    await this.roll();
  }
  private connectedTo: string | undefined;

  private lost(cdpUrl: string): void {
    this.over.add(cdpUrl);
    this.lostAt = Date.now();
    this.reader = undefined;
    this.forget();
    this.hold(this.lostAt);
    this.tell({ kind: 'lost' });
    this.wake();
  }

  private async stopFilm(): Promise<void> {
    const session = this.reader?.session;
    if (session !== undefined) await this.cdp?.send('Page.stopScreencast', {}, session).catch(() => undefined);
  }

  /** Starts the film, or starts it again: Chrome then draws the page as it stands. */
  private async roll(): Promise<void> {
    await this.stopFilm();
    const session = this.reader?.session;
    this.since = 0;
    this.askedUntil = Date.now() + ASKED_MS;
    if (session !== undefined) await this.cdp!.send('Page.startScreencast', { format: 'jpeg', quality: QUALITY, maxWidth: MAX_WIDTH, maxHeight: MAX_HEIGHT }, session);
  }

  private event(m: CdpMessage): void {
    if (m.method === 'Target.targetCreated' || m.method === 'Target.targetDestroyed') { this.tell({ kind: 'tabs_changed' }); return; }
    const { reader } = this;
    if (reader === undefined) return;
    if (m.method === 'Page.screencastFrame' && m.sessionId === reader.session) {
      const { data, metadata, sessionId } = m.params as { data: string; metadata: { timestamp?: number; deviceWidth: number }; sessionId: number };
      if (++this.since > 1) this.settled = false;
      this.askedUntil = 0;
      // Chrome may give the time the frame is due on a screen, a little ahead: it was drawn before it came here.
      const at = Math.min(Date.now(), (metadata.timestamp ?? Infinity) * 1000);
      // The one that waits is from before the runner drew over the page, and still goes. Not settled: the page is asked for again afterwards.
      if (this.drawnOver(at)) { this.pending = true; this.settled = false; return; }
      // Only the newest is kept. Those before it are not acknowledged one by one: Chrome keeps three in flight, and one acknowledgement at a time is what holds the rate.
      this.latest = { data, at, ack: sessionId, deviceWidth: metadata.deviceWidth };
      this.wake();
      return;
    }
    const before = reader.session;
    reader.heard(m);
    if (before !== undefined && reader.session === undefined) { this.forget(); this.wake(); }
  }

  /** Judges the frame that waits, and sends it when it may go. */
  private async take(): Promise<void> {
    const drawn = this.latest!;
    this.latest = undefined;
    const { reader } = this;
    const session = reader?.session;
    try {
      if (reader === undefined || session === undefined || this.signingIn) return;
      const { log } = this;
      log.add(await reader.read());
      // Asked again: the runner's word may have come after the frame.
      if (this.drawnOver(drawn.at)) { this.pending = true; this.settled = false; return; }
      const verdict = log.verdict(drawn.at);
      if (this.opts.unscrubbed !== true && !verdict.send) { this.hold(drawn.at); return; }
      await this.send(drawn, verdict.send && this.opts.unscrubbed !== true ? verdict.boxes : []);
    } finally {
      if (session !== undefined) this.cdp?.send('Page.screencastFrameAck', { sessionId: drawn.ack }, session).catch(() => undefined);
    }
  }

  private async send(drawn: Drawn, boxes: readonly Box[]): Promise<void> {
    const { secrets, front } = this;
    const same = { data: drawn.data, boxes: JSON.stringify(boxes) };
    let frame: CapturedFrame | undefined;
    if (this.newest === undefined || same.data !== this.last?.data || same.boxes !== this.last.boxes) {
      const made = await this.scrub(drawn, boxes);
      // Said while this was being made: a sign-in began, there is another secret, or the browser is on another tab.
      if (this.signingIn || secrets !== this.secrets || front !== this.front) { this.pending = true; return; }
      this.last = same;
      // What changed may all be under the black.
      if (this.newest === undefined || !Buffer.from(made.jpeg).equals(this.newest.jpeg)) frame = { seq: ++this.seq, at: drawn.at, ...made };
    }
    this.pending = false;
    this.endHold(drawn.at);
    // Before the frame: whoever gets the clean page knows by then that it is no longer held.
    this.say('shown');
    if (frame === undefined) return;
    this.newest = frame;
    if (this.live) this.tell({ kind: 'frame', frame });
    if (this.start !== undefined) this.file?.frame(frame, drawn.at - this.start);
  }

  /** With nothing to black out, the browser's own JPEG is the scrubbed one. */
  private async scrub(drawn: Drawn, boxes: readonly Box[]): Promise<Pick<CapturedFrame, 'jpeg' | 'width' | 'height'>> {
    const most = this.opts.frameBytes ?? Infinity;
    const jpeg = new Uint8Array(Buffer.from(drawn.data, 'base64'));
    if (boxes.length === 0) return { jpeg: await fitted(jpeg, most), ...sizeOf(jpeg) };
    const picture = await decode(jpeg);
    blackOut(picture, boxes, picture.width / drawn.deviceWidth);
    return { jpeg: await fitted(await encode(picture, QUALITY), most), width: picture.width, height: picture.height };
  }
}
