// The suggested devices (suggestions, not an allowlist: any agent-browser device name is accepted). Only devices verified on
// agent-browser 0.27.0. `emulated` devices are set with `set device`; `Desktop` is the plain 1280x800 viewport.

export interface DeviceProfile {
  width: number;
  height: number;
  /** Device scale factor. */
  scale: number;
  mobile: boolean;
  /** True when agent-browser emulates the device (`set device "<name>"`), false for the plain default viewport. */
  emulated: boolean;
  /** How it was checked, so a later lane does not have to repeat the probe. */
  verified: string;
}

export const NAMED_DEVICES = {
  Desktop: { width: 1280, height: 800, scale: 1, mobile: false, emulated: false, verified: 'agent-browser 0.27.0 default viewport' },
  'iPhone 15': { width: 393, height: 852, scale: 3, mobile: true, emulated: true, verified: 'agent-browser 0.27.0 `set device`, real Chrome, 2026-11-22' },
  // Verified the same way: `set device` reply, then innerWidth, innerHeight, devicePixelRatio and the user agent in the page.
  'iPhone 16': { width: 393, height: 852, scale: 3, mobile: true, emulated: true, verified: 'agent-browser 0.27.0 `set device`, real Chrome, 2026-11-22' },
  'Pixel 9': { width: 412, height: 923, scale: 2.625, mobile: true, emulated: true, verified: 'agent-browser 0.27.0 `set device`, real Chrome, 2026-11-22' },
  'Galaxy S25': { width: 360, height: 800, scale: 3, mobile: true, emulated: true, verified: 'agent-browser 0.27.0 `set device`, real Chrome, 2026-11-22' },
  iPad: { width: 820, height: 1180, scale: 2, mobile: true, emulated: true, verified: 'agent-browser 0.27.0 `set device`, real Chrome, 2026-11-22' },
} as const satisfies Record<string, DeviceProfile>;

export type DeviceName = keyof typeof NAMED_DEVICES;

/** The names, as a non-empty tuple (for z.enum and the vocabulary). */
export const DEVICE_NAMES = Object.keys(NAMED_DEVICES) as [DeviceName, ...DeviceName[]];

/** Bounds of a custom `{ width, height, scale }` device. */
export const CUSTOM_DEVICE_LIMITS = { width: { min: 200, max: 4096 }, height: { min: 200, max: 4096 }, scale: { min: 0.5, max: 5 } } as const;
