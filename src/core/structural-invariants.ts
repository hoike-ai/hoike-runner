import type { Diff } from './types.js';
import type { A11ySnapshot } from './driver.js';
import type { Invariant } from './invariants.js';
import type { InvariantRegistry } from './invariants.js';

function fail(id: string, expected: unknown, actual: unknown, message: string): Diff {
  return { kind: 'invariant-failed', expected, actual, message: `invariant ${id} failed: ${message}` };
}

function asStringArray(v: unknown): string[] {
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
}

/** All expected accessible names must appear among the snapshot's elements. */
export const navHasNames: Invariant = {
  id: 'ui/nav-has-names',
  check(snapshot, args) {
    const want = asStringArray(args?.names);
    const present = new Set(snapshot.elements.map((e) => e.name).filter((n): n is string => !!n));
    const missing = want.filter((n) => !present.has(n));
    return missing.length === 0 ? null
      : fail(this.id, want, [...present], `missing nav names: ${missing.join(', ')}`);
  },
};

/** All expected control roles must appear among the snapshot's elements. */
export const formHasControls: Invariant = {
  id: 'ui/form-has-controls',
  check(snapshot, args) {
    const want = asStringArray(args?.roles);
    const present = new Set(snapshot.elements.map((e) => e.role));
    const missing = want.filter((r) => !present.has(r));
    return missing.length === 0 ? null
      : fail(this.id, want, [...present], `missing control roles: ${missing.join(', ')}`);
  },
};

const DEFAULT_ERROR_PATTERNS = ['error', 'went wrong', 'not found', 'unauthorized', 'forbidden', 'exception'];

// A pattern matches as a whole word or phrase with an ordinary ending: "error" is in "errors", "fail" is in "failed" and "failing", digits may follow ("Error404"), but "Terror" and
// "Exceptional" are not "error" and "exception".
const wholeWords = (p: string): RegExp => new RegExp(`(?<![\\p{L}\\p{N}])${p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:s|es|ed|d|ing)?(?!\\p{L})`, 'u');

// Crash names are one joined word ("TypeError", "ChunkLoadError", "NullPointerException"): a capital `Error` or `Exception` that ends a name. Read before lowercasing.
const JOINED_CRASH_NAME = /[a-z](?:Error|Exception)(?![a-z])/;

/** No element role/name may match an error pattern. */
export const noErrorSurface: Invariant = {
  id: 'ui/no-error-surface',
  check(snapshot, args) {
    const words = args?.patterns ? asStringArray(args.patterns) : DEFAULT_ERROR_PATTERNS;
    const patterns = words.map((p) => wholeWords(p.toLowerCase()));
    const joined = words.some((p) => p.toLowerCase() === 'error' || p.toLowerCase() === 'exception');
    const hit = snapshot.elements.find((e) => {
      const text = `${e.role} ${e.name ?? ''}`;
      return (joined && JOINED_CRASH_NAME.test(text)) || patterns.some((p) => p.test(text.toLowerCase()));
    });
    return hit === undefined ? null
      : fail(this.id, 'no error surface', hit, `error surface present: ${hit.role} "${hit.name ?? ''}"`);
  },
};

export function registerStructuralInvariants(reg: InvariantRegistry): void {
  reg.register(navHasNames);
  reg.register(formHasControls);
  reg.register(noErrorSurface);
}
