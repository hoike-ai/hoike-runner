import type { Job } from '../contract/job.js';
import type { BrowserDriver } from '../core/driver.js';

// A bot check where a test account is made or tried for the first time. A page can show one that lets the browser pass, so it is looked for only once a stage can't go on, and never touched.

/** Somebody could not sign in, the new account or who gives it its role, and the page showed a bot check. */
export class StoppedByBotCheck extends Error {
  constructor(message: string, cause?: unknown) { super(message, { cause }); this.name = 'StoppedByBotCheck'; }
}

/** What could not go on, what the bot check is turned off for, and what says what else is wrong. */
const SIGN_IN = ['The sign-in', ' for sign-in', 'the sign-in’s own steps say'] as const;
const STEPS = {
  sign_up: ['The sign-up', ' for sign-up', 'the step that failed says'],
  give_role: ['The journey that gives the role', ' on that page', 'the step that failed says'],
  check: SIGN_IN,
} as const;

/** What to tell a person when the page the browser is on shows a bot check; undefined when it shows none, or can't be asked. `at`: what stopped, a sign-in by recipe or the job's own steps. */
export async function botCheckOn(browser: Pick<BrowserDriver, 'detectBotCheck'> | undefined, job: Pick<Job, 'making' | 'target'>, at: 'sign_in' | 'steps'): Promise<string | undefined> {
  if (job.making === undefined) return undefined;
  const seen = await browser?.detectBotCheck?.().catch(() => undefined);
  if (seen?.found !== true) return undefined;
  const [what, where, tells] = at === 'sign_in' ? SIGN_IN : STEPS[job.making.stage];
  // Whether the check let the browser through can't be told from the page, so what else failed is pointed to.
  return `${what} could not go on, and the page shows a bot check. Turn off the bot check${where} on ${job.target.environment.name}, or use its test keys. If it had let the browser through, ${tells} what else is wrong.`;
}
