/**
 * Why the runner itself did not do something, in its own words. A reason may repeat them: they quote nothing of the page and no error of the browser's, and an address in them has
 * no query. Any other error's words may, so a reason gives only its type (`steps/plain-error.ts`).
 */
export class RunnerSaid extends Error {
  constructor(message: string) { super(message); this.name = 'RunnerSaid'; }
}

/** A target the runner looked for itself and nothing on the page matches. */
export class NoElementError extends RunnerSaid {}
