import { abstractRoute } from '../abstraction/route-pattern.js';
import { identify } from './identity.js';
import type { A11ySnapshot, BrowserDriver } from '../core/driver.js';
import type { InvariantRegistry } from '../core/invariants.js';
import { MemoryRecorder } from '../core/recorder.js';
import type { RowStore } from '../core/oracle.js';
import { runExpectation } from '../core/runtime.js';
import type { Diff, EventKind, InvariantRef, RunnableTest } from '../core/types.js';
import type { CheckStatus } from '../core/transcript.js';
import { isAllowedUrl } from '../net/origin.js';
import { describeInvariant, describeTest, FORM_NOT_SET_UP, NAV_NOT_SET_UP } from '../core/describe-check.js';

/**
 * Event kinds that cannot change application data, so a test using them may run inside a journey
 *. click/type/fill/select/press can mutate, even on a read-only env, so they never run.
 */
export const READ_ONLY_EVENT_KINDS: readonly EventKind[] = ['scroll', 'hover', 'back', 'forward', 'navigate'];

const INELIGIBLE_LIFECYCLE = new Set(['retired', 'deprecated', 'quarantined']);

export interface CheckResult {
  /** `core/has-url`, `ui/no-error-surface`, ..., or `test:<expectation id>`. */
  checkId: string;
  status: CheckStatus;
  /** Why the check was skipped / not applicable. */
  reason?: string;
  /** Extra plain-words note, e.g. "not configured". */
  note?: string;
  /** What this check asserts, in plain words, as configured when it ran. Recorded on the transcript. */
  description: string;
  diffs: Diff[];
  testId?: string;
  /** The identity of the element on the checked page that failed the check (the error surface). Never set for a test, which may move the page. */
  element?: string;
}

export interface CheckerDeps {
  driver: BrowserDriver;
  store: RowStore;
  invariants: InvariantRegistry;
  /** The run's mutation guard. Anything other than "cannot mutate" means no test is dispatched. */
  guard: { canMutate(): boolean };
  envId?: string;
  /** Live runs: a navigate test must stay on these origins. Absent (fixture) = unrestricted. */
  allowedOrigins?: readonly string[];
  /** The environment's base URL; a relative navigate path in a test is resolved against it before dispatch. */
  baseUrl?: string;
  /** This run writes to staging (`writes: scoped`), so no in-journey test is dispatched. */
  scopedWrites?: boolean;
}

/** What the checker needs to know of a screen. `checkConfig` is what a person set up for it; the other checks need nothing. */
export interface CheckedScreen {
  routePattern: string;
  role: string;
  checkConfig: { navHasNames?: { names: string[] }; formHasControls?: { roles: string[] } };
}

/** Tests whose surface resolves to this screen (same route pattern and role). */
export function testsForScreen<T extends RunnableTest>(screen: Pick<CheckedScreen, 'routePattern' | 'role'>, all: T[]): T[] {
  return all.filter((t) => t.surface.role === screen.role && abstractRoute(t.surface.route) === screen.routePattern);
}

const COULD_NOT_RUN = 'could not run: ';
const COULD_NOT_RETURN = 'could not return to the screen';

/** A test that should have run and did not. One that is skipped by rule (it could change data, it is retired) is not that. */
export const checkNotDone = (c: Pick<CheckResult, 'status' | 'reason'>): boolean =>
  c.status === 'skipped' && c.reason !== undefined && (c.reason.startsWith(COULD_NOT_RUN) || c.reason === COULD_NOT_RETURN);

function invariantResult(deps: CheckerDeps, ref: InvariantRef, snap: A11ySnapshot, note?: string): CheckResult {
  const diffs = deps.invariants.run([ref], snap);
  // A check that found an element says so in `actual` (the error surface); one that found something missing names no element.
  const at = (diffs[0]?.actual as { ref?: unknown } | null | undefined)?.ref;
  const element = typeof at === 'string' ? identify(snap.elements).find((e) => e.ref === at)?.identity : undefined;
  return {
    checkId: ref.id,
    status: diffs.length === 0 ? 'pass' : 'fail',
    description: describeInvariant(ref),
    diffs,
    ...(note !== undefined ? { note } : {}),
    ...(element !== undefined ? { element } : {}),
  };
}

/**
 * Runs a screen's checks after a journey step lands on it: the four standard invariants, then the
 * screen's eligible read-only tests. Reuses `InvariantRegistry` and `runExpectation`; there is no
 * parallel evaluation logic. Never calls assertCanMutate and never dispatches anything except an
 * eligible test's own event and the restore `open`.
 */
export class ScreenChecker {
  constructor(private readonly deps: CheckerDeps) {}

  async check(input: { snapshot: A11ySnapshot; screen: CheckedScreen; tests: RunnableTest[] }): Promise<CheckResult[]> {
    const { snapshot, screen } = input;
    const out: CheckResult[] = [];

    out.push(invariantResult(this.deps, { id: 'core/has-url' }, snapshot));
    out.push(invariantResult(this.deps, { id: 'ui/no-error-surface' }, snapshot));

    const nav = screen.checkConfig.navHasNames;
    out.push(
      nav && nav.names.length > 0
        ? invariantResult(this.deps, { id: 'ui/nav-has-names', args: { names: nav.names } }, snapshot)
        : { checkId: 'ui/nav-has-names', status: 'pass', note: 'not configured', description: NAV_NOT_SET_UP, diffs: [] },
    );
    const form = screen.checkConfig.formHasControls;
    out.push(
      form && form.roles.length > 0
        ? invariantResult(this.deps, { id: 'ui/form-has-controls', args: { roles: form.roles } }, snapshot)
        : { checkId: 'ui/form-has-controls', status: 'pass', note: 'not configured', description: FORM_NOT_SET_UP, diffs: [] },
    );

    out.push(...(await this.runTests(snapshot, screen, input.tests)));
    return out;
  }

  private async runTests(snapshot: A11ySnapshot, screen: CheckedScreen, tests: RunnableTest[]): Promise<CheckResult[]> {
    const out: CheckResult[] = [];
    const canMutate = this.deps.guard.canMutate();
    let stranded = false;

    for (const t of tests) {
      const base = { checkId: `test:${t.id}`, testId: t.id, description: describeTest(t, this.deps.envId), diffs: [] as Diff[] };
      if (INELIGIBLE_LIFECYCLE.has(t.lifecycle)) {
        out.push({ ...base, status: 'skipped', reason: `test is ${t.lifecycle}` });
        continue;
      }
      if (!READ_ONLY_EVENT_KINDS.includes(t.event.kind)) {
        out.push({ ...base, status: 'skipped', reason: `a ${t.event.kind} test can change data, so it is not run inside a journey` });
        continue;
      }
      if (canMutate) {
        out.push({ ...base, status: 'skipped', reason: this.deps.scopedWrites === true ? 'this run writes to staging, so in-journey tests are not run' : 'this environment is not read-only, so no tests are run' });
        continue;
      }
      if (stranded) {
        out.push({ ...base, status: 'skipped', reason: COULD_NOT_RETURN });
        continue;
      }
      const prepared = this.prepare(t, snapshot.url);
      if ('outside' in prepared) {
        out.push({ ...base, status: 'skipped', reason: 'navigates outside this environment' });
        continue;
      }
      if (t.pre.ui.value !== snapshot.sig) {
        out.push({ ...base, status: 'not-applicable', reason: 'the screen looks different from when this test was written' });
        continue;
      }

      try {
        const result = await runExpectation(
          prepared.test,
          { driver: this.deps.driver, store: this.deps.store, recorder: new MemoryRecorder(), invariants: this.deps.invariants },
          {},
          this.deps.envId !== undefined ? { envId: this.deps.envId } : undefined,
        );
        out.push({ ...base, status: result.verdict === 'pass' ? 'pass' : 'fail', diffs: [...result.pre.diffs, ...result.post.diffs] });
      } catch (err) {
        out.push({ ...base, status: 'skipped', reason: `${COULD_NOT_RUN}${err instanceof Error ? err.message : String(err)}` });
      }

      stranded = !(await this.restore(snapshot, screen));
    }
    return out;
  }

  /**
   * The test to actually run: a relative navigate path becomes an absolute URL on the environment (the
   * driver cannot open a bare path), anything that does not stay on the environment is refused.
   */
  private prepare(t: RunnableTest, currentUrl: string): { test: RunnableTest } | { outside: true } {
    if (t.event.kind !== 'navigate') return { test: t };
    const p = typeof t.event.payload === 'string' ? t.event.payload : '';
    let target = p;
    if (p.startsWith('/') && !p.startsWith('//')) {
      try {
        target = new URL(p, this.deps.baseUrl && this.deps.baseUrl !== '' ? this.deps.baseUrl : currentUrl).toString();
      } catch {
        return { outside: true };
      }
    }
    const allowed = this.deps.allowedOrigins;
    if (allowed !== undefined && !isAllowedUrl(target, allowed)) return { outside: true };
    return { test: target === p ? t : { ...t, event: { ...t.event, payload: target } } };
  }

  /** Re-open the screen's URL and confirm the browser is back on the same screen and state. */
  private async restore(snapshot: A11ySnapshot, screen: CheckedScreen): Promise<boolean> {
    try {
      await this.deps.driver.open(snapshot.url);
      const now = await this.deps.driver.snapshot();
      // Same route is not enough for a single-page app: it must also be the same state.
      return abstractRoute(now.url) === screen.routePattern && now.sig === snapshot.sig;
    } catch {
      return false;
    }
  }
}
