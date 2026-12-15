import type { DeviceClass, Platform } from './common.js';

// Device classes come from the device spec. Findings, rulings and checks scope by class; the exact device stays on the capture.

/**
 * `phone` (touch, width under 600), `tablet` (touch, 600 to 1199), `laptop` (no touch, under 1440), `desktop` (1440 and over).
 * A touch device 1200 or wider is a laptop or a desktop by its width (DR-L0-11); a device with no touch is never a phone or a tablet,
 * so a desktop browser narrowed to 390 px is a `laptop`.
 */
export function deviceClassOf(width: number, touch: boolean): DeviceClass {
  if (touch && width < 600) return 'phone';
  if (touch && width < 1200) return 'tablet';
  return width >= 1440 ? 'desktop' : 'laptop';
}

/**
 * A supplied screenshot's class comes from its size in points. A native iOS or Android screenshot has touch. A mock or a browser
 * screenshot does not say, so it is taken to have touch when it is narrower than a laptop (under 1200 points).
 */
export function deviceClassOfSupplied(platform: Platform, widthPoints: number): DeviceClass {
  const touch = platform === 'ios' || platform === 'android' ? true : widthPoints < 1200;
  return deviceClassOf(widthPoints, touch);
}

/** A device as a kit and a capture describe it: always resolved to numbers, so a reviewer needs no lookup. Points for a native screenshot, CSS px for a page. */
export interface ReviewDevice {
  /** The agent-browser device name (`iPhone 15`), or a model (`iPhone 15 Pro`) for a supplied screenshot. */
  name?: string;
  /** CSS px (a page) or points (a native screen): the viewport width. */
  width: number;
  height: number;
  /** The device pixel ratio: a stored PNG is width × scale pixels wide. */
  scale: number;
  touch: boolean;
  mobile?: boolean;
}
