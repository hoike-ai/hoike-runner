import type { ReachCheckResponse, VisitorJourneyResponse } from '../contract/index.js';
import { RUNNER_LIMITS } from '../contract/index.js';
import { Unavailable, type RunnerClient } from '../serve/client.js';
import type { AppCheck } from '../start/preflight.js';
import { shownAddress } from './account.js';
import { plain } from './device.js';

// How setup ends: it shows that what it set up works. The runner opens the product's address, and then, if the person wants it, a visitor's journey runs on the public pages. Every
// way that can fail has its own sentence, with one thing to try.

export type ProofClient = Pick<RunnerClient, 'reach' | 'visitorJourney'>;

export interface ProofDeps {
  client: ProofClient;
  /** The address the runner opens for the product. */
  app: string;
  say: (line: string) => void;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
  /** Whether anything answers at the app's address, seen from this computer. */
  appAnswers: (app: URL) => Promise<AppCheck>;
  /** Asks the person, and gives what they typed; undefined when they gave up. Absent: there is no terminal to ask in. */
  ask?: ((prompt: string) => Promise<string | undefined>) | undefined;
}

export type ReachProof =
  | { state: 'opened'; address: string; seconds?: number }
  | { state: 'app_not_answering' | 'browser_failed' | 'not_opened'; address: string; reason: string };

export interface JourneyProof {
  /** `going`: it takes longer than setup waits. `not_run`: the person said no, or it could not be started. */
  state: 'passed' | 'failed' | 'stopped' | 'going' | 'not_run';
  /** Whether a person was asked first. */
  asked: boolean;
  /** It only opens public pages. */
  changesData: false;
  url?: string;
  seconds?: number;
  reason?: string;
}

/** A runner that was started a moment ago takes a while to ask for its first work. */
const REACH_MS = 90_000;
const JOURNEY_MS = 5 * 60_000;
const LOOK_EVERY_MS = 2_000;

const inSeconds = (seconds: number): string => `${seconds.toFixed(1)} s`;
const why = (err: unknown): string => (err instanceof Error ? err.message : 'something went wrong');

/** The browser is missing or doesn't start. `problem` says which, and what to do. */
export function browserFailed(say: ProofDeps['say'], app: string, problem: string): ReachProof {
  const address = shownAddress(app);
  say(`The runner has no working browser to open ${address} in. ${problem}`);
  return { state: 'browser_failed', address, reason: problem };
}

/** The runner opens the address, as a visitor would. */
export async function proveReach(deps: ProofDeps): Promise<ReachProof> {
  const { say } = deps;
  const address = shownAddress(deps.app);
  // Looked at from here first: a runner whose app isn't answering takes no work, a check included.
  const answers = await deps.appAnswers(new URL(deps.app));
  if (!answers.ok) {
    say(`${answers.problem} Once it opens in a browser on this computer, run setup again.`);
    return { state: 'app_not_answering', address, reason: answers.problem };
  }
  const notOpened = (reason: string): ReachProof => {
    say(`The runner couldn’t open ${address}. ${reason} When that is fixed, run setup again.`);
    return { state: 'not_opened', address, reason };
  };
  say(`Opening ${address}…`);
  const until = deps.now() + REACH_MS;
  for (;;) {
    let got: ReachCheckResponse;
    try {
      got = await deps.client.reach(RUNNER_LIMITS.claimWaitMs - 5_000);
    } catch (err) {
      if (!(err instanceof Unavailable) || deps.now() >= until) return notOpened(why(err));
      await deps.sleep(LOOK_EVERY_MS);
      continue;
    }
    if ((got.state === 'checking' || got.state === 'no_runner') && deps.now() < until) {
      await deps.sleep(LOOK_EVERY_MS);
      continue;
    }
    if (got.state === 'reached') {
      const opened = got.address !== undefined ? shownAddress(got.address) : address;
      say(`Opened ${opened}${got.seconds !== undefined ? ` in ${inSeconds(got.seconds)}` : ''}.`);
      return { state: 'opened', address: opened, ...(got.seconds !== undefined ? { seconds: got.seconds } : {}) };
    }
    const reason = plain(got.reason ?? (got.state === 'checking' ? 'It is still trying.' : 'It didn’t say why.'));
    return got.browserFailed === true ? browserFailed(say, deps.app, reason) : notOpened(reason);
  }
}

/** Offers the first visitor journey, runs it, and says how it ended. With nobody to ask it runs: it changes nothing. */
export async function proveJourney(deps: ProofDeps): Promise<JourneyProof> {
  const { say, client } = deps;
  const base = { asked: deps.ask !== undefined, changesData: false } as const;
  if (deps.ask !== undefined) {
    const answer = await deps.ask('Run a first visitor journey on your public pages? [Y/n] ');
    if (answer === undefined || /^\s*no?\s*$/i.test(answer)) {
      say('No journey was run.');
      return { state: 'not_run', ...base, reason: 'The person said no.' };
    }
  } else {
    say('Running a first visitor journey on your public pages. There is no terminal to ask in, and it changes nothing.');
  }

  let got: VisitorJourneyResponse;
  try {
    got = await client.visitorJourney();
  } catch (err) {
    say(`The visitor journey couldn’t be started. ${why(err)} To try again, run setup again.`);
    return { state: 'not_run', ...base, reason: why(err) };
  }
  if (got.state === 'refused') {
    const reason = plain(got.reason);
    say(`The visitor journey wasn’t started. ${reason}`);
    return { state: 'not_run', ...base, reason };
  }
  const { journeyRunId, url } = got;
  const link = url !== undefined ? { url } : {};
  if (url !== undefined) say(`Watch it here: ${url}`);

  const until = deps.now() + JOURNEY_MS;
  while (got.state === 'going' && deps.now() < until) {
    await deps.sleep(LOOK_EVERY_MS);
    try {
      got = await client.visitorJourney(journeyRunId);
    } catch (err) {
      // It goes on whether or not Hoʻike answers this time.
      if (err instanceof Unavailable) continue;
      say(`The visitor journey was started, and its result couldn’t be read. ${why(err)}`);
      return { state: 'going', ...base, ...link, reason: why(err) };
    }
    if (got.state === 'refused') break;
  }
  if (got.state === 'going' || got.state === 'refused') {
    say(`The visitor journey is still running after ${String(JOURNEY_MS / 60_000)} minutes.${url !== undefined ? ` Its result will be here: ${url}` : ''}`);
    return { state: 'going', ...base, ...link };
  }
  const time = got.seconds !== undefined ? { seconds: got.seconds } : {};
  const at = url !== undefined ? ` ${url}` : '';
  if (got.state === 'passed') {
    say(`The visitor journey passed${got.seconds !== undefined ? ` in ${inSeconds(got.seconds)}` : ''}.${at}`);
    return { state: 'passed', ...base, ...link, ...time };
  }
  const reason = plain(got.reason ?? 'It didn’t say why.');
  say(`The visitor journey ${got.state === 'failed' ? 'failed' : 'stopped before it could finish'}${got.seconds !== undefined ? ` after ${inSeconds(got.seconds)}` : ''}. ${reason}${at}`);
  return { state: got.state, ...base, ...link, ...time, reason };
}
