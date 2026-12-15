import type { MatchedBranch } from './types.js';
import { matchedKey } from './conditions.js';

// What a step leaves behind for the steps after it: that it ran (`stepRan`), and which branch of its wait or checks held (`matched`, item 8b). Both are
// remembered in the one set of "things that happened", so a later `when` can ask. One helper, so a run, a session and a batch keep the set the same way.

/** The entries a finished step adds to the set: its id, and a key for each branch that held. Nothing for a step with no id. */
export function ranKeysOf(stepId: string | undefined, outcome: { matched?: MatchedBranch[] | undefined }): string[] {
  if (stepId === undefined) return [];
  return [stepId, ...(outcome.matched ?? []).map((m) => matchedKey(stepId, m.in, m.branch))];
}

/** Only the branch keys of a step (for a session that remembers them to take back on an undo). */
export function matchedKeysOf(stepId: string | undefined, outcome: { matched?: MatchedBranch[] | undefined }): string[] {
  return ranKeysOf(stepId, outcome).slice(1);
}
