import { CUSTOM_DEVICE_LIMITS, NAMED_DEVICES } from '../../control/devices.js';
import type { DeviceSpec } from '../../control/types.js';
import type { ReviewDevice } from '../contracts/device.js';

/** A phone-sized stand-in for a device name the table does not know (the same one the fixture driver uses). */
const UNKNOWN_DEVICE: ReviewDevice = { width: 390, height: 844, scale: 3, touch: true, mobile: true };

/** The device a journey or session runs on, as numbers a reviewer needs no lookup for (DR-L0-3). */
export function resolveReviewDevice(spec: DeviceSpec | undefined): ReviewDevice {
  if (spec === undefined) {
    const d = NAMED_DEVICES.Desktop;
    return { name: 'Desktop', width: d.width, height: d.height, scale: d.scale, touch: false, mobile: false };
  }
  if (typeof spec === 'string') {
    const named = (NAMED_DEVICES as Record<string, (typeof NAMED_DEVICES)[keyof typeof NAMED_DEVICES] | undefined>)[spec];
    if (named === undefined) return { ...UNKNOWN_DEVICE, name: spec };
    return { name: spec, width: named.width, height: named.height, scale: named.scale, touch: named.mobile, mobile: named.mobile };
  }
  const lim = CUSTOM_DEVICE_LIMITS;
  const width = Math.min(lim.width.max, Math.max(lim.width.min, spec.width));
  const height = Math.min(lim.height.max, Math.max(lim.height.min, spec.height));
  const mobile = spec.mobile ?? false;
  return { width, height, scale: spec.scale ?? 1, touch: mobile, mobile };
}
