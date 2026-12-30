import type { Box, Platform, ScreenKind } from './common.js';

// Metadata for a screenshot Hoʻike did not take. Everything is optional except `platform`.

export const SUPPLIED_SOURCES = ['simulator', 'device', 'mock', 'browser'] as const;
export type SuppliedSource = (typeof SUPPLIED_SOURCES)[number];

/** A device in points (iOS) or dp (Android): width and height of the screen, and the pixel ratio (`scale`) of the stored image. */
export interface SuppliedDevice {
  model?: string;
  width: number;
  height: number;
  scale: number;
}

/** One entry of an accessibility dump of the screen (an iOS accessibility inspector export, an Android UI dump): enough for the name-based checks. */
export interface SuppliedElement {
  /** The accessibility label. */
  label: string;
  role?: string;
  /** Points, top-left origin. */
  frame: Box;
  /** Where activating it goes, when the dump says (a route, a screen name). Two controls with the same destination are a duplicate. */
  destination?: string;
}

export interface SuppliedMeta {
  platform: Platform;
  /** `nene-mobile`, `groups-mobile`, a mock's project. */
  app?: string;
  device?: SuppliedDevice;
  /** What the screen is called: the key a later upload of the same screen merges on. */
  screenName?: string;
  screenKind?: ScreenKind;
  /** A web screen it shows (a screen id from the library). */
  screenId?: string;
  journeyId?: string;
  /** Free text: what the screen is for, when there is no journey. At most 500 characters. */
  intent?: string;
  /** `default`, `empty`, `error`, `loading`, `long-content`, `dialog-open`. */
  state?: string;
  source?: SuppliedSource;
  /** The app's version, in the uploader's words. */
  version?: string;
  osVersion?: string;
  /** Points. Defaults come from the platform (iOS 54 on a notched phone, Android 24). */
  statusBarHeight?: number;
  homeIndicatorHeight?: number;
  elements?: SuppliedElement[];
  /** The uploader's confirmation that the image shows no other person's personal data. Never `false`. */
  confirmedNoPersonalData?: true;
}

/** Limits on an upload: PNG or JPEG, up to 15 MB, a link good once for ten minutes. */
export const UPLOAD_LIMITS = {
  contentTypes: ['image/png', 'image/jpeg'] as const,
  maxBytes: 15 * 1024 * 1024,
  linkMinutes: 10,
} as const;
