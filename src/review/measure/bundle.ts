import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { BOT_CHECK_SCRIPT } from '../../screens/bot-check.js';
import { PAGE_ATOMS } from './page/atoms.js';
import { PAGE_CHECKS } from './page/checks.js';
import { PAGE_LIB, PAGE_SELECTOR } from './page/lib.js';
import { PAGE_RUN } from './page/run.js';

// The measurement bundle is one versioned, read-only script: the pinned axe-core, unmodified (MPL-2.0: Hoʻike never edits its files), and Hoʻike's
// own checks. Its version is a content hash (`hoike-measure@<hash8>`) of axe's version and of every line of the Hoʻike code, so a change to either is
// visible on every observation.

const require = createRequire(import.meta.url);

export interface MeasureOptions {
  /** `phone`, `tablet`, `laptop`, `desktop`: which checks apply. `auto` lets the page say (a live session does not know its device). */
  deviceClass: 'phone' | 'tablet' | 'laptop' | 'desktop' | 'auto';
  /** The time box for the whole run, axe-core included (3 s). The Hoʻike checks and the layout stop at `checksBudgetMs` of it (default half, at most 1.5 s), axe-core gets the rest. */
  budgetMs?: number;
  checksBudgetMs?: number;
  /**
   * Look for a bot check first, with the fixed script lane P wrote, and answer at once with `botCheck` when there is one: nothing else is run on a page that
   * shows a challenge. A capture asks for it; a session `checks` does not (it only reads, and a person is looking).
   */
  botCheck?: boolean;
  /**
   * Scroll the page to the top and wait this long for it to settle, after the bot check and before anything is measured (boxes are document coordinates, and a fixed or
   * sticky element is only where it belongs at the top); the answer says where the page was (`scrolledFrom`) so a capture can put it back. Nothing is scrolled on a page
   * that shows a bot check.
   */
  scrollToTop?: { settleMs: number };
  /** The most JSON the bundle answers with (256 KiB). */
  maxBytes?: number;
  /** Thresholds from the rubric's checks, keyed by the names `rubric/checks.json` uses. */
  thresholds?: Record<string, number>;
  /** The local layer's token set for `hk:tokens`; without it that check is skipped. */
  tokens?: { colors: string[]; fonts: string[] };
  /** The domain's primary-button selector for `hk:primary-actions`. */
  primarySelector?: string;
  /** Only these: Hoʻike's checks by id, and axe-core's `axe:color-contrast` or `axe:target-size`. No layout is read. */
  only?: readonly string[];
  /** Run axe-core (default true). The session extra `checks` may leave it out. */
  axe?: boolean;
  /** A page with more elements than this skips axe-core (default 4500: about 3 s on the pod's two CPUs). */
  axeMaxNodes?: number;
  axeNodeCap?: number;
  /** The viewport height the atoms are collected for; the window's by default. */
  atomsHeight?: number;
  maxAtoms?: number;
}

export interface MeasureBundle {
  /** `hoike-measure@<hash8>`. */
  readonly version: string;
  readonly axeVersion: string;
  /** The size of the script in bytes, for the delivery figures. */
  readonly bytes: number;
  /** The whole program for one capture: installs the bundle if the page has not got this version, then runs it and answers the result. */
  programFor(opts: MeasureOptions): string;
  /** The parts, joined: what the version hashes besides axe's version. */
  readonly hoikeSource: string;
}

/**
 * The first lines of a program that looks for a bot check before it installs anything: P's fixed, read-only script (`screens/bot-check.ts`) answers JSON text, and a page
 * that shows a challenge gets a short answer (`botCheck`, with where the viewport is) and nothing else runs on it. Hoʻike never interacts with a challenge.
 */
function botCheckStep(version: string): string {
  return `var __bc = null;\ntry { __bc = JSON.parse(${BOT_CHECK_SCRIPT}); } catch (e) { __bc = null; }\nif (__bc && __bc.found) { var __de = document.documentElement; return { version: ${JSON.stringify(version)}, botCheck: { found: true, signal: String(__bc.signal || 'a bot check').slice(0, 120) }, url: location.href, viewport: { w: __de.clientWidth, h: window.innerHeight, dpr: window.devicePixelRatio, scrollY: Math.round(window.scrollY), scrollX: Math.round(window.scrollX) }, doc: { w: __de.scrollWidth, h: __de.scrollHeight, nodes: 0 } }; }\n`;
}

let cached: MeasureBundle | undefined;

/** Reads the pinned axe-core from `node_modules` and builds the bundle once. */
export function loadBundle(): MeasureBundle {
  if (cached !== undefined) return cached;
  const axePath = require.resolve('axe-core/axe.min.js');
  const axeSource = readFileSync(axePath, 'utf8');
  const axeVersion = (JSON.parse(readFileSync(require.resolve('axe-core/package.json'), 'utf8')) as { version: string }).version;
  cached = buildBundle(axeSource, axeVersion);
  return cached;
}

/** The bundle from given sources (tests build one around a small stand-in for axe-core). */
export function buildBundle(axeSource: string, axeVersion: string): MeasureBundle {
  const hoikeSource = [PAGE_LIB, PAGE_SELECTOR, PAGE_CHECKS, PAGE_ATOMS, PAGE_RUN].join('\n');
  const hash = createHash('sha256').update(`axe-core@${axeVersion}\n${hoikeSource}\n${BOT_CHECK_SCRIPT}`).digest('hex').slice(0, 8);
  const version = `hoike-measure@${hash}`;
  const install = [`(function () {`, `var VERSION = ${JSON.stringify(version)};`, hoikeSource, `W.__hoikeMeasure = { version: VERSION, run: run };`, `})();`].join('\n');
  const body = `if (!(W.__hoikeMeasure && W.__hoikeMeasure.version === ${JSON.stringify(version)})) {\n${axeSource}\n;\n${install}\n}\n`;
  const bytes = Buffer.byteLength(body, 'utf8') + 600;
  return {
    version,
    axeVersion,
    bytes,
    hoikeSource,
    programFor: (opts) => {
      const scroll = opts.scrollToTop !== undefined
        ? `var __from = [window.scrollX, window.scrollY];\nif (__from[0] !== 0 || __from[1] !== 0) { window.scrollTo({ top: 0, left: 0, behavior: 'instant' }); await new Promise(function (r) { setTimeout(r, ${String(Math.max(0, Math.min(5_000, Math.round(opts.scrollToTop.settleMs))))}); }); }\n`
        : '';
      const run = opts.scrollToTop !== undefined
        ? `var __res = await W.__hoikeMeasure.run(${JSON.stringify(opts)});\nif (__res && (__from[0] !== 0 || __from[1] !== 0)) __res.scrolledFrom = [Math.round(__from[0]), Math.round(__from[1])];\nreturn __res;\n`
        : `return await W.__hoikeMeasure.run(${JSON.stringify(opts)});\n`;
      return `(async function () {\nvar W = window;\n${opts.botCheck === true ? botCheckStep(version) : ''}${scroll}${body}${run}})()`;
    },
  };
}
