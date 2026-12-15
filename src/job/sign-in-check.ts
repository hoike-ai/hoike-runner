import type { JobOf } from '../contract/job.js';
import type { FinishedEvent } from '../contract/result.js';
import { runJourneyJob, type JourneyJob, type JourneyJobDeps } from './journey.js';

// The runner's half of a sign-in check: the caller opens the browser and signs in as the role, and the check opens the role's start path and says
// where it landed. It is a journey of one step that writes nothing, so the check shows exactly what a journey of that role would meet, and Hoʻike's half is the journey recorder.

/** What this reads of a job. A contract job of kind `sign_in_check` is one. */
export type SignInCheckJob = Pick<JobOf<'sign_in_check'>, 'jobId' | 'capture' | 'target' | 'safety' | 'work'>;

/** The journey a sign-in check runs: open the start path, write nothing. Both halves read the job as this. */
export function journeyOfSignInCheck(job: SignInCheckJob): JourneyJob {
  const { role } = job.work;
  const startPath = job.work.startPath ?? '/';
  return {
    jobId: job.jobId,
    capture: job.capture,
    target: job.target,
    safety: { writes: 'none', ...(job.safety.rules !== undefined ? { rules: job.safety.rules } : {}) },
    work: {
      journeyId: `sign-in-check:${job.target.product?.id ?? ''}:${role}`,
      role,
      steps: [{ id: 's1', event: { kind: 'navigate', payload: startPath }, note: `Open ${startPath} as ${role}` }],
      window: {},
      templates: { fixture: {}, tag: 'signin' },
      checks: [],
    },
  };
}

/** Runs the check and emits `started`, one `step` and `finished`. */
export function runSignInCheckJob(job: SignInCheckJob, deps: JourneyJobDeps): Promise<FinishedEvent> {
  return runJourneyJob(journeyOfSignInCheck(job), deps);
}
