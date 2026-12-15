import { deviceClassOfSupplied } from '../contracts/device.js';
import type { BlockMap } from '../contracts/block-map.js';
import type { DeviceClass, Platform } from '../contracts/common.js';
import type { Observation } from '../contracts/observation.js';
import type { SuppliedDevice, SuppliedElement } from '../contracts/supplied.js';
import type { CheckCatalog } from '../measure/catalog.js';
import type { ObservationFingerprinter } from '../measure/fingerprint.js';
import { runCompositionChecks, type ControlRef, type SkippedCheck } from './composition-checks.js';
import { toBlockMap, type Layout } from './layout.js';
import { layoutFromRaster } from './pixel-layout.js';
import { decodePng, type RasterImage } from './raster.js';
import type { CompositionThresholds } from './thresholds.js';

// Everything Hoʻike computes from a screenshot it may not have taken. The caller (the supplied-capture service on upload, or the
// review capture of a page) stores the block map on the capture and the observations in the observation store.

export interface AnalyzeRasterInput {
  platform: Platform;
  /** The device in points with its pixel ratio. Without it the scale is inferred (an iOS screenshot is 2x or 3x) or taken as 1. */
  device?: Pick<SuppliedDevice, 'width' | 'height' | 'scale'>;
  statusBarHeight?: number;
  homeIndicatorHeight?: number;
  /** An accessibility dump of the screen. With it `hk:duplicate-actions` runs; without it that check is skipped. */
  elements?: readonly SuppliedElement[];
  /** Overrides the class computed from the image's size in points. */
  deviceClass?: DeviceClass;
  catalog?: CheckCatalog;
  thresholds?: Partial<CompositionThresholds>;
  fingerprint: ObservationFingerprinter;
}

export interface AnalyzeImageInput extends AnalyzeRasterInput {
  /** A PNG. */
  png: Uint8Array;
}

export interface ImageAnalysis {
  layout: Layout;
  blockMap: BlockMap;
  observations: Observation[];
  /** Checks that did not run on this image, each with the reason (the kit's coverage). */
  skipped: SkippedCheck[];
  deviceClass: DeviceClass;
  /** Pixels per point used, and where it came from. */
  scale: number;
  scaleSource: 'device' | 'inferred' | 'default';
  /** How long the analysis took, for lane M's cost figure. */
  ms: number;
}

/** iOS screenshots are 2x or 3x and the point width falls in a small range; take the ratio that does. Anything else is 1 (a mock or a browser screenshot). */
export function inferScale(platform: Platform, widthPx: number): { scale: number; source: 'inferred' | 'default' } {
  if (platform === 'ios') {
    for (const s of [3, 2]) {
      const pt = widthPx / s;
      if (pt >= 320 && pt <= 450) return { scale: s, source: 'inferred' };
    }
  }
  if (platform === 'android') {
    for (const s of [2.625, 2.75, 3, 2]) {
      const pt = widthPx / s;
      if (pt >= 320 && pt <= 450) return { scale: s, source: 'inferred' };
    }
  }
  return { scale: 1, source: 'default' };
}

const CONTROL_ROLES = new Set(['button', 'link', 'tab', 'menuitem', 'switch', 'checkbox', 'radio', 'imagebutton', 'image button', 'toggle', 'searchfield', 'textfield']);

/** The controls of an elements dump: the entries that can be activated. An entry with a destination counts whatever its role says. */
export function controlsFromDump(elements: readonly SuppliedElement[]): ControlRef[] {
  return elements
    .filter((e) => (e.role !== undefined && CONTROL_ROLES.has(e.role.toLowerCase())) || (e.destination !== undefined && e.destination !== ''))
    .map((e) => ({ label: e.label, ...(e.role !== undefined ? { role: e.role } : {}), ...(e.destination !== undefined ? { destination: e.destination } : {}), box: { ...e.frame } }));
}

export function analyzeImage(input: AnalyzeImageInput): ImageAnalysis {
  return analyzeRaster(decodePng(input.png), input);
}

/** The same analysis of pixels that are already decoded (the upload service decodes once to check the image, then re-encodes it). */
export function analyzeRaster(raster: RasterImage, input: AnalyzeRasterInput): ImageAnalysis {
  const t0 = performance.now();
  let scale: number;
  let scaleSource: ImageAnalysis['scaleSource'];
  if (input.device !== undefined && input.device.scale > 0) {
    scale = input.device.scale;
    scaleSource = 'device';
  } else {
    const inferred = inferScale(input.platform, raster.width);
    scale = inferred.scale;
    scaleSource = inferred.source;
  }
  const layout = layoutFromRaster(raster, {
    scale,
    platform: input.platform,
    ...(input.statusBarHeight !== undefined ? { statusBarHeight: input.statusBarHeight } : {}),
    ...(input.homeIndicatorHeight !== undefined ? { homeIndicatorHeight: input.homeIndicatorHeight } : {}),
  });
  const deviceClass = input.deviceClass ?? deviceClassOfSupplied(input.platform, layout.width);
  const { observations, skipped } = runCompositionChecks({
    layout,
    basis: 'image',
    platform: input.platform,
    deviceClass,
    ...(input.elements !== undefined ? { controls: controlsFromDump(input.elements) } : {}),
    ...(input.catalog !== undefined ? { catalog: input.catalog } : {}),
    ...(input.thresholds !== undefined ? { thresholds: input.thresholds } : {}),
    fingerprint: input.fingerprint,
    noControlsReason: 'needs a DOM or an elements dump (accessibility labels and frames); none was supplied with this screenshot',
  });
  return { layout, blockMap: toBlockMap(layout), observations, skipped, deviceClass, scale, scaleSource, ms: performance.now() - t0 };
}
