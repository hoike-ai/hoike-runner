import { describe, expect, it } from 'vitest';
import type { ReachCheckResponse, VisitorJourneyResponse } from '../contract/index.js';
import { RequestRefused, Unavailable } from '../serve/client.js';
import { proveJourney, proveReach, type ProofDeps } from './prove.js';

const APP = 'http://localhost:58640/';
const URL_ = 'https://hoike.example.com/journey-runs/jr_1';

/** Hoʻike's answers, one for each time it is asked (the last one goes on); an Error is thrown. The clock moves only while setup waits. */
function world(answers: { reach?: Array<ReachCheckResponse | Error>; journey?: Array<VisitorJourneyResponse | Error> } = {}, over: Partial<ProofDeps> = {}) {
  const said: string[] = [];
  const asked: string[] = [];
  const runs: Array<string | undefined> = [];
  let t = 0;
  const next = <T>(list: Array<T | Error> | undefined): T => {
    const a = list!.length > 1 ? list!.shift()! : list![0]!;
    if (a instanceof Error) throw a;
    return a;
  };
  const deps: ProofDeps = {
    app: APP, say: (l) => said.push(l), sleep: async (ms) => { t += ms; }, now: () => t, appAnswers: async () => ({ ok: true }),
    ask: async (prompt) => { asked.push(prompt); return ''; },
    client: { reach: async () => next(answers.reach), visitorJourney: async (id) => { runs.push(id); return next(answers.journey); } },
    ...over,
  };
  return { deps, said, asked, runs };
}

describe('the runner opens the address', () => {
  it('says what it opened and in how long, once a runner started a moment ago has taken the check', async () => {
    const w = world({ reach: [{ state: 'no_runner', reason: 'Your runner isn’t connected.' }, new Unavailable('no answer in time'), { state: 'checking' }, { state: 'reached', address: 'http://localhost:58640', seconds: 3.8 }] });
    expect(await proveReach(w.deps)).toEqual({ state: 'opened', address: 'http://localhost:58640', seconds: 3.8 });
    expect(w.said.at(-1)).toBe('Opened http://localhost:58640 in 3.8 s.');
  });

  it('a runner whose browser doesn’t start is told apart from an address that doesn’t open', async () => {
    const browser = world({ reach: [{ state: 'not_checked', browserFailed: true, reason: 'Chrome did not start on the runner’s computer. Check that Chrome opens there, then run it again.' }] });
    expect(await proveReach(browser.deps)).toMatchObject({ state: 'browser_failed' });
    expect(browser.said.at(-1)).toBe('The runner has no working browser to open http://localhost:58640 in. Chrome did not start on the runner’s computer. Check that Chrome opens there, then run it again.');
    const other = world({ reach: [{ state: 'not_reached', reason: 'It answered with an error (502).' }] });
    expect(await proveReach(other.deps)).toMatchObject({ state: 'not_opened', reason: 'It answered with an error (502).' });
  });

  it('gives up on a runner that never takes the check, with Hoʻike’s reason', async () => {
    const w = world({ reach: [{ state: 'no_runner', reason: 'Your runner isn’t connected. Start it on the computer that can open this address.' }] });
    expect(await proveReach(w.deps)).toMatchObject({ state: 'not_opened' });
    expect(w.said.at(-1)).toContain('Your runner isn’t connected.');
  });
});

describe('the first visitor journey', () => {
  const going: VisitorJourneyResponse = { state: 'going', journeyRunId: 'jr_1', url: URL_ };

  it('is offered, watched by its link, and ends with its result, time and link', async () => {
    const w = world({ journey: [going, going, new Unavailable('no answer in time'), { ...going, state: 'passed', seconds: 6.24 }] });
    expect(await proveJourney(w.deps)).toEqual({ state: 'passed', asked: true, changesData: false, url: URL_, seconds: 6.24 });
    expect(w.asked).toEqual(['Run a first visitor journey on your public pages? [Y/n] ']);
    // Started once, then read by its id.
    expect(w.runs).toEqual([undefined, 'jr_1', 'jr_1', 'jr_1']);
    expect(w.said).toEqual([`Watch it here: ${URL_}`, `The visitor journey passed in 6.2 s. ${URL_}`]);
  });

  it('one that fails says so plainly, with the step’s own reason', async () => {
    const w = world({ journey: [going, { ...going, state: 'failed', seconds: 4, reason: 'Step 2 failed: The page did not load.' }] });
    expect(await proveJourney(w.deps)).toMatchObject({ state: 'failed', reason: 'Step 2 failed: The page did not load.' });
    expect(w.said.at(-1)).toBe(`The visitor journey failed after 4.0 s. Step 2 failed: The page did not load. ${URL_}`);
  });

  it('is not started for a person who says no, or gives up', async () => {
    for (const answer of ['n', 'No', undefined]) {
      const w = world({}, { ask: async () => answer });
      expect(await proveJourney(w.deps)).toMatchObject({ state: 'not_run', asked: true });
      expect(w.runs).toEqual([]);
    }
  });

  it('one Hoʻike doesn’t start is said with its reason', async () => {
    const limit = world({ journey: [{ state: 'refused', reason: 'Your plan has 10 journeys, and all are in use.' }] });
    expect(await proveJourney(limit.deps)).toMatchObject({ state: 'not_run', reason: 'Your plan has 10 journeys, and all are in use.' });
    expect(limit.said).toEqual(['The visitor journey wasn’t started. Your plan has 10 journeys, and all are in use.']);
    const broken = world({ journey: [new RequestRefused(400, 'invalid_request')] });
    expect(await proveJourney(broken.deps)).toMatchObject({ state: 'not_run' });
  });

  it('one that takes too long is left going, with where its result will be', async () => {
    const w = world({ journey: [going] });
    expect(await proveJourney(w.deps)).toEqual({ state: 'going', asked: true, changesData: false, url: URL_ });
    expect(w.said.at(-1)).toBe(`The visitor journey is still running after 5 minutes. Its result will be here: ${URL_}`);
  });
});
