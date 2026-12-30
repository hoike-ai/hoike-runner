import type { Job } from '../contract/job.js';
import type { FinishedEvent } from '../contract/result.js';
import { runCrawlJob, type CrawlJobDeps } from './crawl.js';
import { runJourneyJob, type JourneyJobDeps } from './journey.js';
import { measuringOf } from './measure.js';
import { runReachJob, type ReachJobDeps } from './reach.js';
import { runSignInCheckJob } from './sign-in-check.js';

// One entry for a runner that has been handed a job it has accepted (`acceptJob`): which half runs it. The caller has opened the browser and signed in as the job's role; it closes it.

/** What every kind of job needs; a kind takes what it reads. */
export type RunJobDeps = JourneyJobDeps & CrawlJobDeps & Pick<ReachJobDeps, 'waiting' | 'load'>;

/** A `session` is not run here: its commands arrive one at a time, not in a job. Nor is an `own_sign_in`, which is a person's to do before there is a browser to run it in. */
export class NotRunHere extends Error {
  constructor(readonly kind: Job['kind']) {
    super(`a ${kind} job is not run in one go`);
    this.name = 'NotRunHere';
  }
}

export function runJob(job: Job, rawDeps: RunJobDeps): Promise<FinishedEvent> {
  // A job that is measured is measured as it says, unless the caller measures it otherwise.
  const deps = (job.capture === 'review' || job.capture === 'compare') &&job.kind !== 'session' && rawDeps.measuring === undefined ? { ...rawDeps, measuring: measuringOf(job) } : rawDeps;
  switch (job.kind) {
    case 'journey':
    case 'sweep':
      return runJourneyJob(job, deps);
    case 'sign_in_check':
      return runSignInCheckJob(job, deps);
    case 'crawl':
      return runCrawlJob(job, deps);
    case 'reach':
      return runReachJob(job, deps);
    case 'session':
    case 'own_sign_in':
      return Promise.reject(new NotRunHere(job.kind));
  }
}
