import type { DeviceClass, IsoDateTime, JsonValue, LensId, Platform, ScreenKind } from './common.js';

// The rubric: sources, requirements, categories and checks. Requirements are data, not code. They are loaded from
// `rubric/` into these shapes; the kit builder picks the ones that apply.

/** S1 open, S2 verbatim-only, S3 reference and paraphrase, S4 link-only; `ours` is Hoʻike's own text (the Example App layer, the mobile-web facts). */
export const STORAGE_CLASSES = ['S1', 'S2', 'S3', 'S4', 'ours'] as const;
export type StorageClass = (typeof STORAGE_CLASSES)[number];

/** Standards, then packs (future), then the local layer. Rulings sit above all three but are not a rubric layer. */
export const RUBRIC_LAYERS = ['standard', 'pack', 'local'] as const;
export type RubricLayer = (typeof RUBRIC_LAYERS)[number];

export const SOURCE_STATUSES = ['active', 'retired'] as const;
export type SourceStatus = (typeof SOURCE_STATUSES)[number];

/** A standard or guideline family at a version, with its licence and storage class. */
export interface RubricSource {
  /** The registry key: `wcag22`, `nn10`, `hig`, `fl`; a future pack is `pack.<publisher>.<name>`. */
  key: string;
  title: string;
  version: string;
  /** When the standard was issued: a date, or a year, as the publisher states it ("2024-12-12", "1994, reviewed 2024"). */
  issued?: string;
  /** An SPDX id or the licence's URL. Required in every class: the loader refuses a source without one. */
  license: string;
  storageClass: StorageClass;
  url: string;
  retrievedAt: IsoDateTime;
  layer: RubricLayer;
  status: SourceStatus;
  publisher?: string;
  /** The notice shown with stored text: S2's W3C copyright notice and document status, S1's licence notice with "changes marked". */
  notice?: string;
  /** S3's credit line ("Jakob Nielsen, Nielsen Norman Group"). */
  credit?: string;
  /** True for names taken from a standard nobody has checked yet (ISO 9241-110 and 24495-1). */
  unverified?: boolean;
  /** Where the source's requirements apply by default; a requirement may say otherwise. Absent means every platform. */
  platforms?: Platform[];
  /** GS-14: the domain (customer) a `local`-layer source belongs to; only that domain may select it. Required on every local source (the loader refuses one without), absent on the others. */
  domainId?: string;
  note?: string;
}

export interface RubricCategory {
  /** `UX.INPUT.TARGETS`. */
  id: string;
  label: string;
  /** The parent category (SKOS `broader`). Absent on a top-level category. */
  broader?: string;
  description?: string;
}

export const TEXT_KINDS = ['verbatim', 'open', 'none'] as const;
/** What `text` is, by the source's storage class: S2 stores `verbatim` text, S1 `open` text, S3 and S4 and `ours` store none (the paraphrase is a separate field). */
export type TextKind = (typeof TEXT_KINDS)[number];

export const REQUIREMENT_STATUSES = ['draft', 'active', 'retired'] as const;
export type RequirementStatus = (typeof REQUIREMENT_STATUSES)[number];

/** Where a requirement applies. A field left out means "everywhere". */
export interface Applicability {
  platforms?: Platform[];
  deviceClasses?: DeviceClass[];
  screenKinds?: ScreenKind[];
  roles?: string[];
}

/** One criterion, heuristic or rule of a source. */
export interface RubricRequirement {
  /** `<sourceKey>:<code>`: `wcag22:2.5.8`. */
  id: string;
  sourceKey: string;
  code: string;
  /** How the research note writes it: `WCAG-2.5.8`, `NN-H5`, `FL-MOBILE-TAP`. */
  displayId?: string;
  officialTitle: string;
  /** Only S1 (`open`) and S2 (`verbatim`, unmodified, with the source's notice). */
  text?: string;
  textKind: TextKind;
  /** Our own words. For S3 it is the stored content; for S2 it explains the verbatim text. */
  paraphrase?: string;
  url: string;
  /** WCAG's A, AA or AAA; absent elsewhere. */
  level?: string;
  /** A WCAG A or AA requirement. Nothing may relax it, and a ruling cannot suppress it out of view. */
  floor: boolean;
  /** Category ids (leaves). */
  categories: string[];
  /** Requirements this one matches across sources (SKOS exactMatch and closeMatch, not told apart in phase 1). */
  matches: string[];
  /** Requirements or categories a local rule refines (`hk:refines`). */
  refines: string[];
  lens: LensId;
  applies: Applicability;
  /** Numbers a check or a reviewer may use; facts, allowed in every storage class: `{minTargetPx: 24}`. */
  thresholds?: JsonValue;
  /** The revision of our paraphrase; the id is stable across revisions. */
  rev: number;
  layer: RubricLayer;
  status: RequirementStatus;
  rubricVersion?: string;
  /** `loader` for a requirement loaded from `rubric/`; otherwise the person or agent who drafted it. */
  writtenBy: string;
  approvedBy?: string;
  approvedAt?: IsoDateTime;
}

export const CHECK_ENGINES = ['axe', 'hoike', 'web-vitals', 'lighthouse'] as const;
export type CheckEngine = (typeof CHECK_ENGINES)[number];

/** D, A or J (the research note): deterministic, deterministic-with-judgment-needed, or judgment. */
export const MEASURABILITIES = ['D', 'A', 'J'] as const;
export type Measurability = (typeof MEASURABILITIES)[number];

/** What a check runs on: the page's DOM, a decoded image, or a supplied screenshot's elements dump. */
export const CHECK_BASES = ['dom', 'image', 'elements'] as const;
export type CheckBasis = (typeof CHECK_BASES)[number];

export const CHECK_STATUSES = ['active', 'planned', 'retired'] as const;
export type CheckStatus = (typeof CHECK_STATUSES)[number];

/** A deterministic test from an embedded engine (`axe:target-size`, `wv:inp`) or Hoʻike's own (`hk:input-font`). Data, so a threshold or `autoPropose` changes without code. */
export interface RubricCheck {
  /** `axe:<rule>`, `hk:<check>` or `wv:<metric>`. */
  id: string;
  engine: CheckEngine;
  /** The engine's version (`axe-core@4.14.0`) or the bundle's (`hoike-measure@<hash8>`). */
  version: string;
  measurability: Measurability;
  title: string;
  description?: string;
  lens: LensId;
  /** Which bases it can run on. A supplied capture runs only `image` (and `elements` with a dump). */
  basis: CheckBasis[];
  /** Why it is skipped on a supplied screenshot, in the words the kit's coverage uses ("axe: needs a DOM"). Present when `basis` has no `image`. */
  skipReason?: string;
  applies: Applicability;
  /** Requirement ids it implements. */
  implements: string[];
  /** Category leaves; the first is the leaf an observation's fingerprint uses. */
  categories: string[];
  /** The measurement reviewer turns a failing observation of this check into a finding. */
  autoPropose: boolean;
  /** `{ bands: 3, chromeShare: 0.33 }`: the numbers the check compares with. */
  thresholds?: JsonValue;
  status: CheckStatus;
}

/** A rubric version is a content hash of the files. */
export interface RubricVersion {
  /** 16 hex characters of the files' combined SHA-256. */
  id: string;
  files: { path: string; hash: string }[];
  counts: { sources: number; categories: number; requirements: number; checks: number };
  createdAt: IsoDateTime;
}

/** `rubric/sources/<key>.json`: one source and its requirements. The loader computes `id`, `sourceKey`, `layer`, `status` and `writtenBy`. */
export type RubricRequirementInput = Omit<RubricRequirement, 'id' | 'sourceKey' | 'layer' | 'status' | 'rubricVersion' | 'writtenBy' | 'approvedBy' | 'approvedAt' | 'floor' | 'rev'> & {
  floor?: boolean;
  rev?: number;
};
export interface RubricSourceFile {
  format: 'hoike-rubric-source/1';
  source: RubricSource;
  requirements: RubricRequirementInput[];
}
/** `rubric/categories.json`. */
export interface RubricCategoriesFile {
  format: 'hoike-rubric-categories/1';
  categories: RubricCategory[];
}
/** `rubric/checks.json`. */
export interface RubricChecksFile {
  format: 'hoike-rubric-checks/1';
  checks: RubricCheck[];
}

/** What the loader hands the store for a new version: the whole rubric as of the files. */
export interface RubricSnapshot {
  version: RubricVersion;
  sources: RubricSource[];
  categories: RubricCategory[];
  requirements: RubricRequirement[];
  checks: RubricCheck[];
}
