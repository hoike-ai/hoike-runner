import { z } from 'zod';
import type { Box, Landmark } from '../core/driver.js';
import type { EngineEvent } from '../core/types.js';
import { EVENT_KINDS } from '../control/step-schema.js';
import { objectOf } from './parts.js';

// Shapes that a job and a result both carry.

export const landmark = objectOf<Landmark>()({ role: z.string(), name: z.string().optional() });
export const box = objectOf<Box>()({ x: z.number(), y: z.number(), width: z.number(), height: z.number() });
export const sizeSchema = z.object({ width: z.number().positive(), height: z.number().positive() }).strict();
export const engineEvent = objectOf<EngineEvent>()({ kind: z.enum(EVENT_KINDS), target: z.object({ ref: z.string() }).strict().optional(), payload: z.unknown() });

/** An address the browser's network refused, and why. The page, a script or a raw command asked for it. */
export const refusedAddress = z.object({ address: z.string().max(300), why: z.string() }).strict();
export type RefusedAddress = z.infer<typeof refusedAddress>;
