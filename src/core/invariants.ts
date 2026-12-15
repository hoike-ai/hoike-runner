import type { Diff } from './types.js';
import type { InvariantRef } from './types.js';
import type { A11ySnapshot } from './driver.js';

export interface Invariant {
  id: string;
  check(snapshot: A11ySnapshot, args?: Record<string, unknown>): Diff | null;
}

export const hasUrlInvariant: Invariant = {
  id: 'core/has-url',
  check(snapshot) {
    if (snapshot.url && snapshot.url.length > 0) return null;
    return {
      kind: 'invariant-failed',
      expected: 'non-empty url',
      actual: snapshot.url,
      message: `invariant core/has-url failed: snapshot url is empty`,
    };
  },
};

export class InvariantRegistry {
  private byId = new Map<string, Invariant>();

  register(inv: Invariant): void {
    this.byId.set(inv.id, inv);
  }

  run(refs: InvariantRef[], snapshot: A11ySnapshot): Diff[] {
    const diffs: Diff[] = [];
    for (const ref of refs) {
      const inv = this.byId.get(ref.id);
      if (!inv) throw new Error(`InvariantRegistry: unknown invariant '${ref.id}'`);
      const d = inv.check(snapshot, ref.args);
      if (d) diffs.push(d);
    }
    return diffs;
  }
}
