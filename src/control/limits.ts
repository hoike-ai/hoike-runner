/** The most steps a journey runs, each step of a leg it uses counted. The one limit on a journey's length: a save, a session's draft, a run's start and a runner's job all read it. */
export const JOURNEY_MAX_STEPS = 500;

/** What someone is told whose journey has more. `withLegs`: some of the steps are its legs'. */
export const tooManySteps = (steps: number, withLegs = false): string =>
  `${withLegs ? 'With its legs this' : 'This'} journey has ${String(steps)} steps; a journey can have at most ${String(JOURNEY_MAX_STEPS)}. Split it into two journeys, and run them together with a tag.`;
