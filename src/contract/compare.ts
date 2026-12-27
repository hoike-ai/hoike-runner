import { z } from 'zod';
import type { Landmark } from '../core/driver.js';
import { objectOf } from './parts.js';

// A compare capture: a page held still and measured, so that the same page of another build can be laid beside it. This file is the one place that says what its layout list
// looks like, how much it may hold, and what a job may ask of it. The runner only measures; what changed, and what caused it, is Hoʻike's to work out.

export const COMPARE_LIMITS = {
  /** Screenshots of one page, top to bottom. A review capture keeps its own, lower limit. */
  segments: 20,
  /** Items of one page's layout list. */
  layoutItems: 3_000,
  /** The layout list as JSON. */
  layoutBytes: 512 * 1024,
  /** How long a page may take to hold still, once its fonts, pictures and animations were seen to. */
  settleMs: 5_000,
  /** The most characters of a name, a landmark's name or a heading. */
  nameChars: 200,
} as const;

/** The most screenshots a capture that is not a compare capture may hold. */
export const REVIEW_SEGMENTS = 8;

/** Why an item is not simply part of the page's flow: it, or something around it, is fixed, sticky, or inside an area that scrolls by itself. */
export const LAYOUT_PINS = ['fixed', 'sticky', 'inner-scroll'] as const;
export type LayoutPin = (typeof LAYOUT_PINS)[number];

/** One thing a person sees on the page. The list is in document order, and an item comes after the item it is in. */
export interface LayoutItem {
  /** The place in the list of the closest item around it. Absent: none is. Always lower than the item's own place. */
  parent?: number;
  /** Its ARIA role. Three more are ours: `text` (words with no role of their own), `block` (a box that is painted: a card, a panel), and the tag of a `video`, `canvas` or `iframe`. */
  role: string;
  /** Its label, or its words. Scrubbed. Never what somebody typed into a field. */
  name?: string;
  /** The closest landmark around it. */
  landmark?: Landmark;
  /** The last heading before it in that landmark. Absent for a heading. */
  heading?: string;
  /** In CSS pixels from the top left corner of the page, with the page scrolled to its top. */
  box: { x: number; y: number; w: number; h: number };
  /** How many lines its words take. Absent when it has none of its own. */
  lines?: number;
  pinned?: LayoutPin;
}

const size = z.number().finite().min(0);
const words = z.string().max(COMPARE_LIMITS.nameChars);

const layoutItemSchema = objectOf<LayoutItem>()({
  parent: z.number().int().min(0).optional(),
  role: z.string().min(1).max(40),
  name: words.optional(),
  landmark: objectOf<Landmark>()({ role: z.string().min(1).max(40), name: words.optional() }).optional(),
  heading: words.optional(),
  box: z.object({ x: z.number().finite(), y: z.number().finite(), w: size, h: size }).strict(),
  lines: z.number().int().min(1).optional(),
  pinned: z.enum(LAYOUT_PINS).optional(),
});

export const layoutSchema = z.array(layoutItemSchema).max(COMPARE_LIMITS.layoutItems).superRefine((items, ctx) => items.forEach((item, i) => {
  if (item.parent !== undefined && item.parent >= i) ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'an item comes after the item it is in', path: [i, 'parent'] });
}));

/** What a job may ask of its compare captures. Each is optional: absent, the limit above, and the page is held still. */
export const compareSettingsSchema = z.object({
  segments: z.number().int().min(1).max(COMPARE_LIMITS.segments).optional(),
  layoutItems: z.number().int().min(1).max(COMPARE_LIMITS.layoutItems).optional(),
  /** `false`: animations keep running and the caret stays, for a page that breaks when it is held still. */
  freeze: z.boolean().optional(),
}).strict();
export type CompareSettings = z.infer<typeof compareSettingsSchema>;
