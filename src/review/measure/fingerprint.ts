import { createHash } from 'node:crypto';
import type { DeviceClass } from '../contracts/common.js';

// A fingerprint is "the same issue in the same place": the SHA-256 of the product, the screen, the device class, the category leaf, and the anchor
// with its volatile parts normalised. An observation's fingerprint is built the same way from the check's category leaf. The finding service
// builds a finding's fingerprint with the same recipe; this is the one for observations, so they can meet (a finding's `observationRefs`, the
// verification by a check passing on the same anchor).

const MONTH = '(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\\.?';
const DATE_PATTERNS: RegExp[] = [
  /\b\d{4}-\d{2}-\d{2}(?:[t ]\d{2}:\d{2}(?::\d{2})?z?)?\b/gi,
  new RegExp(`\\b${MONTH}\\s+\\d{1,2}(?:,?\\s+\\d{4})?\\b`, 'gi'),
  new RegExp(`\\b\\d{1,2}\\s+${MONTH}(?:\\s+\\d{4})?\\b`, 'gi'),
  /\b\d{1,2}\/\d{1,2}(?:\/\d{2,4})?\b/g,
  /\b\d{1,2}:\d{2}(?::\d{2})?\s?(?:am|pm)?\b/gi,
];

/** Volatile parts of an anchor made stable: the test scope tag (`hk` and six hex digits) removed, dates to `@date`, digits to `#`, whitespace collapsed, case folded. */
export function normalizeAnchor(anchor: string): string {
  let a = anchor.replace(/\bhk[0-9a-f]{6}\b/gi, '');
  for (const re of DATE_PATTERNS) a = a.replace(re, '@date');
  a = a.replace(/\d+/g, '#');
  return a.replace(/\s+/g, ' ').trim().toLowerCase();
}

export interface FingerprintParts {
  productId: string;
  /** The screen id, else the app and the screen name of a supplied screenshot (DR-L0-7). */
  screenKey: string;
  deviceClass: DeviceClass;
  /** The first category leaf of the check (`UX.LAYOUT.CHROME`). */
  categoryLeaf: string;
  /** An element identity, a landmark path, or (on an image) `band:3` and `block:3.0`. */
  anchor: string;
}

/** 64 hex characters. */
export function fingerprintOf(p: FingerprintParts): string {
  const text = [p.productId, p.screenKey, p.deviceClass, p.categoryLeaf, normalizeAnchor(p.anchor)].join('\u0000');
  return createHash('sha256').update(text).digest('hex');
}

/** The part of a fingerprint a capture fixes: the caller supplies the anchor and the category leaf per observation. */
export type ObservationFingerprinter = (categoryLeaf: string, anchor: string) => string;

export function makeFingerprinter(base: { productId: string; screenKey: string; deviceClass: DeviceClass }): ObservationFingerprinter {
  return (categoryLeaf, anchor) => fingerprintOf({ ...base, categoryLeaf, anchor });
}
