import type { GuardMode, GuardName, GuardSettings, JourneyStep, WriteMode } from '../control/types.js';
import type { CheckOutcome, GuardSkip } from './types.js';
import { plain } from './util.js';
import type { StepFlags } from './write-guard.js';

// Guards are defaults, not walls. Every implicit guard has a mode, `on` (fail), `warn` (report and pass) or
// `off`, resolved from the step, then the session or journey, then the environment flags, then the built-in default. The one
// guard that cannot be overridden is `guard:sensitive-field`: it protects secrets.

export type GuardSource = 'step' | 'context' | 'flag' | 'default';
export interface GuardResolution { mode: GuardMode; source: GuardSource }

/** As long as the message that a stored result keeps (`src/replay/results.ts`). */
const REASON_MAX = 500;

/** Built-in defaults. A scoped write outside the allowlist warns; the console guard is off until asked for. */
const DEFAULTS: Record<GuardName, GuardMode> = {
  'no-change': 'on', value: 'on', option: 'on', 'failed-request': 'on', 'unscoped-write': 'on', 'write-not-allowed': 'warn', 'denied-write': 'on', 'console-error': 'off', layout: 'on',
};

/** The effective mode of a guard for one step. `step.allow` is the older spelling of "off" for two guards. */
export function resolveGuard(name: GuardName, step: Pick<JourneyStep, 'guards' | 'allow'>, context: GuardSettings | undefined, flags: StepFlags): GuardResolution {
  const explicit = step.guards?.[name];
  if (explicit !== undefined) return { mode: explicit, source: 'step' };
  if ((name === 'no-change' || name === 'failed-request') && step.allow?.includes(name)) return { mode: 'off', source: 'step' };
  if (name === 'write-not-allowed' && step.guards?.strict !== undefined) return { mode: step.guards.strict ? 'on' : 'warn', source: 'step' };
  const ctx = context?.[name];
  if (ctx !== undefined) return { mode: ctx, source: 'context' };
  if (name === 'write-not-allowed' && context?.strict !== undefined) return { mode: context.strict ? 'on' : 'warn', source: 'context' };
  if (name === 'no-change' && flags.noChangeGuard === 'off') return { mode: 'off', source: 'flag' };
  if (name === 'unscoped-write' && flags.unscopedWrites === 'warn') return { mode: 'warn', source: 'flag' };
  return { mode: DEFAULTS[name], source: 'default' };
}

/** What a guard found, in the words of the check row it becomes. */
export interface Violation {
  label: string;
  expected: string;
  /** The specific message; for a guard it is also the step's failure reason. */
  actual: string;
  /** The warning sentence when the guard is downgraded (defaults to `actual`). */
  warning?: string;
  /** A finding that is a warning even when the guard is `on` (a write with no response, unless the step is strict). The guard's `off` still hides it. */
  warnOnly?: boolean;
  /** The identity of the one element the guard looked at, for a guard that looks at one. */
  element?: string;
}

/** Is `strict` set for this step: the step's own value, else the session's or journey's? Strict turns the guards that warn by default into failures. */
export function isStrict(step: Pick<JourneyStep, 'guards'>, context: GuardSettings | undefined): boolean {
  return step.guards?.strict ?? context?.strict ?? false;
}

/** The guard results of one step: checks that failed or warned, warning sentences, and the guards that were skipped. */
export class GuardLedger {
  readonly checks: CheckOutcome[] = [];
  readonly warnings: string[] = [];
  readonly skipped: GuardSkip[] = [];

  /**
   * Apply one guard. `violation` is what it found (undefined when the step is fine). Returns true when the guard FAILED
   * the step. A guard that is off is listed as skipped and its finding is not looked at.
   */
  apply(name: GuardName, how: GuardResolution, violation: (() => Violation | undefined) | undefined): boolean {
    const id = `guard:${name}`;
    if (how.mode === 'off') {
      if (how.source !== 'default') this.skipped.push({ id, mode: 'off', source: how.source === 'flag' ? 'flag' : how.source });
      return false;
    }
    const v = violation?.();
    if (how.mode === 'warn' && how.source !== 'default') this.skipped.push({ id, mode: 'warn', source: how.source });
    if (v === undefined) return false;
    const element = v.element !== undefined ? { element: v.element } : {};
    if (how.mode === 'on' && v.warnOnly !== true) {
      this.checks.push({ id, kind: 'guard', label: v.label, status: 'fail', expected: plain(v.expected), actual: plain(v.actual, REASON_MAX), ...element });
      return true;
    }
    const text = plain(v.warning ?? v.actual, 400);
    this.checks.push({ id, kind: 'guard', label: v.label, status: 'not-applicable', warning: true, expected: plain(v.expected), actual: text, ...element });
    this.warnings.push(text);
    return false;
  }
}

/** Is this write mode one where the guard applies? Used to decide what the "guards skipped" list may mention. */
export const guardAppliesTo = (name: GuardName, writes: WriteMode): boolean => (name === 'unscoped-write' ? writes === 'none' : name === 'write-not-allowed' ? writes === 'scoped' : true);
