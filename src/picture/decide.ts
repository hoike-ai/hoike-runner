import type { PictureFingerprint } from '../contract/shared.js';
import type { PICTURE_REASONS } from '../contract/result.js';
import { changedBlocks } from './fingerprint.js';

export type PictureReason = (typeof PICTURE_REASONS)[number];

export interface KeepDecision {
  /** Kept because it matters. False: it matches the last kept picture. */
  keep: boolean;
  why: PictureReason;
}

/**
 * Whether a picture matters, by the rules for keeping pictures. Kept when the step failed, it is the first picture for this journey version, step and device, the
 * page structure changed, the text changed, or the pixels changed. The step before a failure is kept too, but that is known only a step later (see `PictureKeeper`).
 * Anything that cannot be compared is kept.
 * @param last the last KEPT picture's fingerprint, never the one just before (a slow drift would otherwise never add up)
 */
export function decidePicture(o: { failed: boolean; last: PictureFingerprint | undefined; now: PictureFingerprint | undefined }): KeepDecision {
  if (o.failed) return { keep: true, why: 'step_failed' };
  if (o.now === undefined) return { keep: true, why: 'always_kept' };
  if (o.last === undefined) return { keep: true, why: 'first' };
  if (o.last.sig !== o.now.sig) return { keep: true, why: 'structure_changed' };
  if (o.last.text !== o.now.text) return { keep: true, why: 'text_changed' };
  const blocks = changedBlocks(o.last, o.now);
  if (blocks === undefined) return { keep: true, why: 'pixels_changed' };
  if (blocks > 0) return { keep: true, why: 'pixels_changed' };
  return { keep: false, why: 'unchanged' };
}
