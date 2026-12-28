import { createHash } from 'node:crypto';
import type { PendingPicture, StepPicture } from '../contract/result.js';
import type { PictureFingerprint } from '../contract/shared.js';
import type { ScreenshotImage } from '../core/driver.js';
import { decidePicture, type KeptReason } from './decide.js';
import type { TakenPicture } from '../job/picture.js';

// M2: what the runner does with each picture once it is taken. One that matches the last kept one is not uploaded: it is "the same as picture X". The step before a failure is
// kept, and nobody knows it is that until the next step ends, so a picture that would be dropped waits until then. Its step does not: the step's result says that the picture is
// pending, and what became of it is said on its own.

/** The last kept picture of a step, for this journey version and device. Hoʻike sends these with the job. */
export interface LastKept { step: number; pictureId: string; fingerprint: PictureFingerprint }

/** Where the bytes of a picture go. Events name the picture by the id this answers with. */
export interface PictureSink {
  keep(picture: { step: number; image: ScreenshotImage; sha256: string }): Promise<string>;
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

type Say = (step: number, picture: StepPicture) => Promise<void>;

/** What a step's result says of its picture before anything is decided. */
export function pendingOf({ image, boxes }: Pick<Taken, 'image' | 'boxes'>): PendingPicture {
  return {
    kept: 'pending',
    ...(image.width !== undefined && image.height !== undefined ? { image: { width: image.width, height: image.height } } : {}),
    ...(boxes ? { viewport: boxes.viewport, boxes: boxes.byIdentity, ...(boxes.hidden.length > 0 ? { hidden: boxes.hidden } : {}) } : {}),
  };
}

export class PictureKeeper {
  private readonly last: ReadonlyMap<number, LastKept>;
  /** Matches the last kept one, and is dropped unless the next step fails. */
  private waiting: { taken: Taken; sameAs: LastKept } | undefined;

  /** `last`: what this run's pictures are compared with. `every`: nothing is compared, and each picture is kept. */
  constructor(last: readonly LastKept[], private readonly sink: PictureSink, private readonly usage: Usage, private readonly every = false) {
    this.last = new Map(last.map((l) => [l.step, l]));
  }

  /** A step's result was sent. Says what became of the picture before it, if that waited for this, and then of its own, unless that waits for the next. */
  async stepEnded(failed: boolean, taken: Taken | undefined, say: Say): Promise<void> {
    await this.settle(failed, say);
    if (taken === undefined) return;
    const prior = this.last.get(taken.step);
    const decision = this.every ? { keep: true, why: 'always_kept' as const } : decidePicture({ failed, last: prior?.fingerprint, now: taken.fingerprint });
    if (decision.keep) await say(taken.step, await this.upload(taken, decision.why));
    else this.waiting = { taken, sameAs: prior! };
  }

  /** No step comes after the last one: its picture is not from before a failure. */
  runEnded(say: Say): Promise<void> {
    return this.settle(false, say);
  }

  private async settle(beforeFailure: boolean, say: Say): Promise<void> {
    const { waiting } = this;
    if (waiting === undefined) return;
    this.waiting = undefined;
    const { taken, sameAs } = waiting;
    await say(taken.step, beforeFailure ? await this.upload(taken, 'before_failure') : { kept: 'same', sameAs: sameAs.pictureId, bytes: taken.image.bytes.byteLength });
  }

  private async upload({ step, image, fingerprint }: Taken, why: KeptReason): Promise<StepPicture> {
    const bytes = image.bytes.byteLength;
    const sha256 = createHash('sha256').update(image.bytes).digest('hex');
    let pictureId: string;
    try {
      pictureId = await this.sink.keep({ step, image, sha256 });
    } catch (err) {
      return { kept: 'none', reason: err instanceof Error ? err.message : String(err) };
    }
    this.usage.picturesKept++;
    this.usage.bytesUploaded += bytes;
    return { kept: 'uploaded', pictureId, sha256, bytes, why, ...(fingerprint !== undefined ? { fingerprint } : {}) };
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
