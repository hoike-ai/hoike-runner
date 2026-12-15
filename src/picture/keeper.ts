import { createHash } from 'node:crypto';
import type { JobEvent, StepEvent, StepPicture } from '../contract/result.js';
import type { PictureFingerprint } from '../contract/shared.js';
import type { ScreenshotImage } from '../core/driver.js';
import { decidePicture, type PictureReason } from './decide.js';
import type { TakenPicture } from '../job/picture.js';

// M2: what the runner does with each picture once it is taken. `shadow`: every picture is uploaded, and the event says what the rule
// decided (`why`, and `wouldDrop` for one it would not have kept). `on`: a picture that matches the last kept one is not uploaded; its step says "same as picture X". The
// step before a failure is kept, and nobody knows it is that until the next step ends, so a picture that would be dropped is held (with its step's event) until then.

export type PictureMode = 'off' | 'shadow' | 'on';

/** The last kept picture of a step, for this journey version and device. Hoʻike sends these with the job. */
export interface LastKept { step: number; pictureId: string; fingerprint: PictureFingerprint }

export interface PictureKeepPolicy {
  mode: PictureMode;
  last: readonly LastKept[];
}

/** Where the bytes of a picture go. The step's event names the picture by the id this answers with. */
export interface PictureSink {
  keep(picture: { step: number; image: ScreenshotImage; sha256: string }): Promise<string>;
  /** In-process: the product's mode and the last kept pictures of this journey, which Hoʻike reads from its own index. Absent, or undefined: every picture is kept, as before M2. */
  policy?(q: { journeyId: string; productId?: string; envId?: string; scope: string }): Promise<PictureKeepPolicy | undefined>;
}

type Image = Extract<TakenPicture, { image: ScreenshotImage }>;

/** A picture taken and not yet decided. */
export interface Taken {
  step: number;
  image: ScreenshotImage;
  boxes: Image['boxes'];
  fingerprint: PictureFingerprint | undefined;
}

export interface Usage { picturesTaken: number; picturesKept: number; bytesCaptured: number; bytesUploaded: number }

interface Held { taken: Taken; sameAs: LastKept }

export class PictureKeeper {
  private readonly last = new Map<number, LastKept>();
  private deferred: { event: StepEvent; held: Held } | undefined;

  constructor(readonly policy: PictureKeepPolicy, private readonly sink: PictureSink, private readonly usage: Usage) {
    for (const l of policy.last) this.last.set(l.step, l);
  }

  /**
   * The picture for a step whose verdict is known. A picture that matches the last kept one, in mode `on`, is returned as `held`: its event waits for the next step (`send`).
   */
  async settle(taken: Taken, failed: boolean): Promise<{ picture: StepPicture } | { held: Held }> {
    const prior = this.last.get(taken.step);
    const decision = decidePicture({ failed, last: prior?.fingerprint, now: taken.fingerprint });
    if (decision.keep) return { picture: await this.upload(taken, decision.why) };
    if (this.policy.mode === 'shadow') return { picture: await this.upload(taken, decision.why, { wouldDrop: true }) };
    return { held: { taken, sameAs: prior! } };
  }

  /**
   * Sends an event, after the one held back: the step before a failure is kept, any other is "same as" the picture it matched. A step's own `held` picture puts its event off.
   */
  async send(event: JobEvent, emit: (e: JobEvent) => Promise<void>, held?: Held): Promise<void> {
    const waiting = this.deferred;
    this.deferred = undefined;
    if (waiting !== undefined) {
      const failed = event.type === 'step' && event.status === 'fail';
      await emit({ ...waiting.event, picture: await this.resolve(waiting.held, failed) });
    }
    if (held !== undefined && event.type === 'step') this.deferred = { event, held };
    else await emit(event);
  }

  private async resolve(held: Held, beforeFailure: boolean): Promise<StepPicture> {
    if (beforeFailure) return this.upload(held.taken, 'before_failure');
    const boxes = held.taken.boxes?.byIdentity;
    return { kept: 'same', sameAs: held.sameAs.pictureId, bytes: held.taken.image.bytes.byteLength, ...(boxes !== undefined ? { boxes } : {}) };
  }

  private async upload(taken: Taken, why: PictureReason, o: { wouldDrop?: boolean } = {}): Promise<StepPicture> {
    const { image } = taken;
    const bytes = image.bytes.byteLength;
    const sha256 = createHash('sha256').update(image.bytes).digest('hex');
    let pictureId: string;
    try {
      pictureId = await this.sink.keep({ step: taken.step, image, sha256 });
    } catch (err) {
      return { kept: 'none', reason: err instanceof Error ? err.message : String(err) };
    }
    this.usage.picturesKept++;
    this.usage.bytesUploaded += bytes;
    // What was kept becomes what the next picture of this step is compared with (a picture shadow would drop is not).
    if (taken.fingerprint !== undefined && o.wouldDrop !== true) this.last.set(taken.step, { step: taken.step, pictureId, fingerprint: taken.fingerprint });
    const { boxes } = taken;
    return {
      kept: 'uploaded', pictureId, sha256, bytes, why,
      ...(image.width !== undefined && image.height !== undefined ? { image: { width: image.width, height: image.height } } : {}),
      ...(boxes ? { viewport: boxes.viewport, boxes: boxes.byIdentity, ...(boxes.hidden.length > 0 ? { hidden: boxes.hidden } : {}) } : {}),
      ...(taken.fingerprint !== undefined ? { fingerprint: taken.fingerprint } : {}),
      ...(o.wouldDrop === true ? { wouldDrop: true as const } : {}),
    };
  }
}

/**
 * Which pictures are comparable: those of the same journey steps on the same screen size. A journey edited has other steps, so its first pictures are all kept.
 * `steps` is the journey's own definition, so an edit to any step, its guards or its checks moves the scope.
 */
export function pictureScopeOf(steps: readonly unknown[], viewport: { width: number; height: number; deviceScaleFactor?: number } | undefined): string {
  const digest = createHash('sha256').update(JSON.stringify(steps)).digest('hex').slice(0, 12);
  return viewport === undefined ? digest : `${digest}:${String(viewport.width)}x${String(viewport.height)}@${String(viewport.deviceScaleFactor ?? 1)}`;
}
