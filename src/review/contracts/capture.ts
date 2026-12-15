import type { Box, DeviceClass, IsoDateTime, Platform, ScreenKind } from './common.js';
import type { BlockMap } from './block-map.js';
import type { ReviewDevice } from './device.js';
import type { SuppliedMeta } from './supplied.js';

// A review capture is one screen on one device in one state, captured for review (or supplied). Id `cap_…`.

// A journey run's capture is `journey_run` (was `run`, which a rolled-back image may still write).
export const CAPTURE_ORIGINS = ['journey_run', 'session', 'supplied'] as const;
export type CaptureOrigin = (typeof CAPTURE_ORIGINS)[number];

/** The env id a supplied capture has: it has no environment, so no staging fence applies to it. */
export const SUPPLIED_ENV_ID = 'supplied';

/** One viewport screenshot of a scroll position. A segment knows its `scrollY`, so an element box maps onto any segment. */
export interface CaptureSegment {
  /** The screenshot's id (`shot_…`) in the screenshot store. */
  screenshotId: string;
  /** CSS px scrolled from the top of the page; 0 for the first segment and for a supplied image. */
  scrollY: number;
  /** The image's size in CSS px or points: what a finding's bbox is measured in. */
  viewport: { width: number; height: number };
  /** The PNG is `viewport × scale` pixels. */
  scale: number;
}

/** One element of the capture, with its box in document coordinates (a supplied screenshot's elements dump maps here too). */
export interface CaptureElement {
  /** An element identity as unique-targets writes them: `button "Save" in main`. */
  identity: string;
  box: Box;
  role?: string;
  name?: string;
  /** Where activating it goes: a link's target, a dump's destination. */
  destination?: string;
}

/** web-vitals per capture, lab values from one run: informational. */
export interface Vitals {
  lcpMs?: number;
  cls?: number;
  inpMs?: number;
  fcpMs?: number;
  ttfbMs?: number;
}

/** What a review capture cost, for lane M's figure. */
export interface CaptureTimings {
  settleMs?: number;
  segmentsMs?: number;
  bundleMs?: number;
  snapshotMs?: number;
  blocksMs?: number;
  totalMs?: number;
}

/** The limits the spec sets on what a capture stores. */
export const CAPTURE_LIMITS = {
  segments: 8,
  snapshotBytes: 64 * 1024,
  elementsBytes: 256 * 1024,
  observationBytes: 256 * 1024,
  bundleMs: 3000,
} as const;

/** A capture as stored (`review_captures`) and as `get_capture` returns it. */
export interface ReviewCaptureRecord {
  id: string;
  origin: CaptureOrigin;
  platform: Platform;
  /** Present on a supplied capture. */
  suppliedMeta?: SuppliedMeta;
  /** The image block map. Computed for supplied captures and for captured pages. */
  blocks?: BlockMap;
  runId?: string;
  stepIndex?: number;
  sessionId?: string;
  domainId: string;
  /** `supplied` for a supplied capture. */
  envId: string;
  screenId?: string;
  /** The structural signature at capture time. */
  sig?: string;
  route?: string;
  /** Denormalized for filtering and for the fingerprint of a supplied screen (DR-L0-8). */
  app?: string;
  screenName?: string;
  screenKind?: ScreenKind;
  device: ReviewDevice;
  deviceClass: DeviceClass;
  /** `default`, `empty`, `error`, ... A capture's state is what a later one is compared with. */
  state: string;
  /** CSS px (or points) of the whole page; the image height for a supplied capture. */
  pageHeight: number;
  segments: CaptureSegment[];
  /** A compact, scrubbed accessibility snapshot with page text, at most 64 KiB. Absent when supplied. */
  snapshot?: string;
  /** At most 256 KiB. */
  elements: CaptureElement[];
  bundleVersion?: string;
  vitals?: Vitals;
  timings?: CaptureTimings;
  createdAt: IsoDateTime;
}
