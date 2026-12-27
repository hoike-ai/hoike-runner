import type { Box as DriverBox, Landmark } from '../../core/driver.js';

// Shared vocabulary of the design reviewer. Later code builds
// against these names, and a change to them is a decision, not an edit in passing.

/** Any JSON value. Observation measurements, thresholds and journal payloads are this. */
export type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };

/** A rectangle in CSS px (a captured page) or points (a supplied native screenshot), top-left origin. `w` and `h`, not the driver's width and height. */
export interface Box {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** The driver's element box (`width`, `height`) as a review box. */
export function boxFromDriver(b: DriverBox): Box {
  return { x: b.x, y: b.y, w: b.width, h: b.height };
}

export type { Landmark };

export const DEVICE_CLASSES = ['phone', 'tablet', 'laptop', 'desktop'] as const;
export type DeviceClass = (typeof DEVICE_CLASSES)[number];

/** Where a screenshot came from. A captured web page is `web`. */
export const PLATFORMS = ['web', 'ios', 'android', 'mock'] as const;
export type Platform = (typeof PLATFORMS)[number];

export const SCREEN_KINDS = ['list', 'detail', 'form', 'overview', 'chat', 'settings', 'onboarding', 'marketing', 'auth', 'empty'] as const;
export type ScreenKind = (typeof SCREEN_KINDS)[number];

/** The fixed list pattern scopes use until components arrive in phase 2. */
export const COMPONENT_TYPES = ['navigation-bar', 'toolbar', 'large-title', 'tab-bar', 'list', 'list-row', 'button', 'fab', 'card', 'dialog', 'form-field', 'empty-state'] as const;
export type ComponentType = (typeof COMPONENT_TYPES)[number];

/** The six lenses, in the order a kit asks for them. */
export const LENS_IDS = ['composition', 'platform', 'flow', 'content', 'accessibility', 'performance'] as const;
export type LensId = (typeof LENS_IDS)[number];

export interface Lens {
  id: LensId;
  title: string;
  /** The question a reviewer answers through this lens, in plain words. */
  asks: string;
}

/** Nielsen's severity ratings. A `problem` finding carries 1 to 4; 0 ("not a problem") is never recorded. */
export const SEVERITIES = [1, 2, 3, 4] as const;
export type Severity = (typeof SEVERITIES)[number];

/** The grade of one screen. "poor" is the word for "functional but icky". */
export const GRADES = ['excellent', 'good', 'acceptable', 'poor', 'broken'] as const;
export type Grade = (typeof GRADES)[number];

/** Three kinds of statement, kept apart. A finding is a judgment; a strength is welcome; an opportunity is neither a defect nor a strength. */
export const FINDING_KINDS = ['problem', 'opportunity', 'strength'] as const;
export type FindingKind = (typeof FINDING_KINDS)[number];

/** Who judged. `model` is declared and unused until the switch. */
export const REVIEWER_KINDS = ['agent', 'measurement', 'model', 'person'] as const;
export type ReviewerKind = (typeof REVIEWER_KINDS)[number];

/** A reviewer as stored: the batch's own identity plus what Hoʻike adds from the token ("Hoʻike adds the token id and its owner"). */
export interface ReviewerIdentity {
  kind: ReviewerKind;
  name: string;
  version?: string;
  model?: string;
  session?: string;
  tokenId?: string;
  owner?: string;
}

/** Which surface a write came in through. `seed` and `loader` are Hoʻike's own start-up writes (intent seeds, the rubric loader). */
export const VIAS = ['mcp', 'dashboard', 'measurement', 'seed', 'loader'] as const;
export type Via = (typeof VIAS)[number];

/** The ledger scopes a ruling, decision or pattern exception can have. */
export const SCOPE_KINDS = ['finding', 'screen', 'component', 'role', 'device', 'app', 'product'] as const;
export type ScopeKind = (typeof SCOPE_KINDS)[number];

/** A scope is a conjunction: every field present must match; absent means "any". `kind` says how specific it is meant to be. */
export interface Scope {
  kind: ScopeKind;
  productId: string;
  app?: string;
  screenId?: string;
  componentId?: string;
  role?: string;
  deviceClass?: DeviceClass;
}

/** What a question about knowledge is asked of: one screen on one device (or one supplied screenshot). */
export interface SubjectFacts {
  productId: string;
  app?: string;
  platform: Platform;
  screenId?: string;
  /** A supplied screenshot's name, when it has no screen id. */
  screenName?: string;
  screenKind?: ScreenKind;
  role?: string;
  deviceClass: DeviceClass;
  componentIds?: readonly string[];
  componentTypes?: readonly ComponentType[];
}

/** ISO 8601 UTC instant, as every timestamp in a contract is written. */
export type IsoDateTime = string;
export const ISO_DATE_TIME_PATTERN = '^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}(\\.\\d{1,6})?Z$';
