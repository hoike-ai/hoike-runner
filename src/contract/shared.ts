import { z } from 'zod';
import type { Box, Landmark } from '../core/driver.js';
import type { EngineEvent } from '../core/types.js';
import { EVENT_KINDS } from '../control/step-schema.js';
import { idSchema, objectOf, sha256Schema } from './parts.js';

// Shapes that a job and a result both carry.

export const landmark = objectOf<Landmark>()({ role: z.string(), name: z.string().optional() });
export const box = objectOf<Box>()({ x: z.number(), y: z.number(), width: z.number(), height: z.number() });
export const sizeSchema = z.object({ width: z.number().positive(), height: z.number().positive() }).strict();
export const engineEvent = objectOf<EngineEvent>()({ kind: z.enum(EVENT_KINDS), target: z.object({ ref: z.string() }).strict().optional(), payload: z.unknown() });

/**
 * A small summary of a kept picture, enough to say whether the next one differs: the average color of each block (6 hex digits a block, row by row), the page's structure, and
 * a checksum of its visible text. The text itself is not in it.
 */
export const pictureFingerprintSchema = z.object({
  /** How it was worked out. Fingerprints of different methods are never compared. */
  method: z.number().int().min(1),
  image: sizeSchema,
  columns: z.number().int().min(1).max(64),
  rows: z.number().int().min(1).max(64),
  colors: z.string().regex(/^[0-9a-f]*$/),
  text: sha256Schema,
  sig: z.string(),
}).strict().refine((f) => f.colors.length === f.columns * f.rows * 6, { message: 'colors needs 6 hex digits for every block', path: ['colors'] });
export type PictureFingerprint = z.infer<typeof pictureFingerprintSchema>;

/** An address the browser's network refused, and why. The page, a script or a raw command asked for it. */
export const refusedAddress = z.object({ address: z.string().max(300), why: z.string() }).strict();
export type RefusedAddress = z.infer<typeof refusedAddress>;

/** The last kept picture of a step, for this journey version and device. */
export const lastPictureSchema = z.object({ step: z.number().int().min(0), pictureId: idSchema, fingerprint: pictureFingerprintSchema }).strict();
