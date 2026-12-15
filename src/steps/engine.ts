import type { BrowserDriver } from '../core/driver.js';
import type { Check, Condition, JourneyStep } from '../control/types.js';
import type { CheckOutcome, GuardDefaults, PageState, ScreenView, StepContext, StepEngine, StepOutcome, StoryProgress } from './types.js';
import type { Story } from '../control/types.js';
import type { StepObservation } from '../replay/scrub.js';
import { evaluateAll, evaluateCondition, type EvalEnv } from './conditions.js';
import { describeCondition } from './describe-condition.js';
import { executeStep, stepBudgetMs, type ExecOptions } from './execute-step.js';
import { ranKeysOf } from './ran.js';
import { buildScreenView, type ScreenViewOptions } from './screen-view.js';
import { abortableSleep, POLL_MS, type Sleep } from './wait.js';
import { flagsFromEnv, type StepFlags } from './write-guard.js';
import { pageStateOf } from './util.js';
import { isOffEnvironment, offEnvironmentMessage, sendBack } from './environment.js';
import { resolveConditionTemplates, type TemplateValues } from './templates.js';

// The C3 step engine: one implementation, shared by live sessions and journey runs.

export interface StepEngineOptions {
  /** Rollback levers. Default: read from HOIKE_NO_CHANGE_GUARD and HOIKE_UNSCOPED_WRITES. */
  flags?: Partial<StepFlags>;
  /** Milliseconds between polls of a wait. Default 250. Tests make it small. */
  pollMs?: number;
  /** The clock for deadlines and timings (epoch ms). */
  now?: () => number;
  sleep?: Sleep;
  /** The environment the flags are read from. Default `process.env`. */
  env?: Record<string, string | undefined>;
  /** How long a step waits for its target to be there and enabled before it acts. Default 10 s; `guards.actionTimeoutMs` on a step, session or journey beats it. */
  actionTimeoutMs?: number;
}

const DEFAULT_VIEWPORT = { width: 1280, height: 800 } as const;

export class DefaultStepEngine implements StepEngine {
  private readonly exec: ExecOptions;
  /** A driver's viewport, read once (it only changes with `setDevice`). */
  private readonly viewports = new WeakMap<BrowserDriver, { width: number; height: number }>();

  constructor(opts: StepEngineOptions = {}) {
    this.exec = {
      flags: { ...flagsFromEnv(opts.env ?? process.env), ...(opts.flags ?? {}) },
      pollMs: opts.pollMs ?? POLL_MS,
      now: opts.now ?? Date.now,
      sleep: opts.sleep ?? abortableSleep,
      ...(opts.actionTimeoutMs !== undefined ? { actionTimeoutMs: opts.actionTimeoutMs } : {}),
    };
  }

  /** The guard defaults this engine runs with (the rollback levers), as the status and the vocabulary report them. */
  get flags(): GuardDefaults {
    return { noChangeGuard: this.exec.flags.noChangeGuard, unscopedWrites: this.exec.flags.unscopedWrites };
  }

  async execute(step: JourneyStep, ctx: StepContext): Promise<StepOutcome> {
    // A step that says `guards: {"denied-write": "off"}` ITSELF tells the page's request guard to let a call on the deny list through for this step alone
    //. Nothing wider lifts it (a journey's or a session's setting, or "warn", which means report and pass): the skill promises "on the step", and a
    // call that emails people or pays for a model is never sent by a setting that was made for something else. A step that does not ask costs no browser call.
    const lift = ctx.driver.setDeniedAllowed !== undefined && step.guards?.['denied-write'] === 'off';
    if (lift) await ctx.driver.setDeniedAllowed!(true).catch(() => undefined);
    try {
      return await executeStep(step, ctx, this.exec);
    } finally {
      if (lift) await ctx.driver.setDeniedAllowed!(false).catch(() => undefined);
    }
  }

  /**
   * The page as Claude Code sees it. The viewport is `extras.viewport` (a session knows its device), else what the
   * driver's `elementBoxes` reports, else 1280x800.
   */
  async observe(ctx: StepContext, extras: { viewport?: { width: number; height: number }; reuseMs?: number } & ScreenViewOptions = {}): Promise<{ state: PageState; screen: ScreenView }> {
    // `reuseMs`: the page as a step just read it (nothing has run since) is shown again instead of read again.
    let state = pageStateOf(await ctx.driver.snapshot(extras.reuseMs !== undefined ? { maxAgeMs: extras.reuseMs } : undefined));
    // A page that is off the environment is never shown as the app: the browser is sent back, and the screen says so.
    let outside: string | undefined;
    if (isOffEnvironment(state.url, ctx.allowedOrigins)) {
      const left = state.url;
      const back = await sendBack(ctx.driver, ctx);
      if (back !== undefined) {
        try {
          state = pageStateOf(await ctx.driver.snapshot());
        } catch {
          /* the screen below is of the page as it was read */
        }
      }
      outside = offEnvironmentMessage(left, back, 'look');
    }
    let viewport = extras.viewport ?? this.viewports.get(ctx.driver);
    if (viewport === undefined) {
      try {
        viewport = (await ctx.driver.elementBoxes?.())?.viewport;
      } catch {
        viewport = undefined;
      }
      if (viewport !== undefined) this.viewports.set(ctx.driver, viewport);
    }
    const { viewport: _v, reuseMs: _r, ...view } = extras;
    const screen = buildScreenView(state, viewport ?? { ...DEFAULT_VIEWPORT }, view);
    return { state, screen: outside !== undefined ? { ...screen, alerts: [outside, ...screen.alerts] } : screen };
  }

  /**
   * Run a mixed batch (typed, selector, script and raw steps) in order through the one executor. Each step
   * gets its own budget (capped by `opts.deadline`), and `ranSteps` grows as steps run so `stepRan` works across the batch.
   * By default it stops at the first failure; `continueOnFailure` runs on. A skipped step is not a failure.
   */
  async executeBatch(
    steps: JourneyStep[],
    ctx: StepContext,
    opts: { stopOnFailure?: boolean; continueOnFailure?: boolean; deadline?: number; signal?: AbortSignal } = {},
  ): Promise<{ outcomes: StepOutcome[]; stoppedAt?: number }> {
    const stop = opts.continueOnFailure === true ? false : opts.stopOnFailure !== false;
    const ran = new Set(ctx.ranSteps);
    const outcomes: StepOutcome[] = [];
    for (let i = 0; i < steps.length; i++) {
      const step = steps[i]!;
      if (opts.signal?.aborted) return { outcomes, stoppedAt: i };
      const deadline = Math.min(opts.deadline ?? Infinity, this.exec.now() + stepBudgetMs(step, ctx.guards));
      const outcome = await this.execute(step, { ...ctx, ranSteps: ran, deadline, ...(opts.signal ? { signal: opts.signal } : {}) });
      outcomes.push(outcome);
      if (outcome.status !== 'skipped') for (const k of ranKeysOf(step.id, outcome)) ran.add(k);
      if (outcome.status === 'fail' && stop) return { outcomes, stoppedAt: i };
    }
    return { outcomes };
  }

  /** `stepRan` answers from `extras.ranSteps`. Ids are `step:<id>`, or `step:check-<n>` for a condition without one. */
  evaluate(conditions: Array<Condition | Check>, state: PageState, observation?: StepObservation, extras: { ranSteps?: ReadonlySet<string> } = {}): CheckOutcome[] {
    return evaluateAll(conditions, { state, observation, ranSteps: extras.ranSteps });
  }
}

/** The engine live sessions and journey runs share. */
export function createStepEngine(opts: StepEngineOptions = {}): DefaultStepEngine {
  return new DefaultStepEngine(opts);
}

/**
 * Is the story done? Evaluates every `doneWhen` condition on one page state. Deterministic: the same state gives the
 * same answer. Used after every session step and at the end of a run.
 */
export function evaluateStory(
  story: Story | undefined,
  state: PageState,
  extras: { observation?: StepObservation; ranSteps?: ReadonlySet<string>; /** Resolves `{{fixture.*}}` and `{{gen.*}}` in the done conditions. */ templates?: TemplateValues } = {},
): StoryProgress {
  if (story === undefined || story.doneWhen.length === 0) return { done: true, unmet: [] };
  const env: EvalEnv = { state, observation: extras.observation, ranSteps: extras.ranSteps };
  const unmet = story.doneWhen
    .map((c) => (extras.templates ? resolveConditionTemplates(c, extras.templates) : c))
    .filter((c) => !evaluateCondition(c, env).holds)
    .map((c) => describeCondition(c));
  return { done: unmet.length === 0, unmet };
}
