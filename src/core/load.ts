import { availableParallelism, loadavg } from 'node:os';

export interface Load { load: number; processors: number }
/** How busy this computer is: what waits for a processor, on average over the last minute. */
export const loadNow = (): Load => ({ load: loadavg()[0] ?? 0, processors: availableParallelism() });

/** How busy this computer is, in a sentence of numbers, or undefined when it has a processor for everything that waits. */
export const crowdedAt = ({ load, processors }: Load): string | undefined =>
  (load > processors ? `That computer was very busy: load ${String(Math.round(load))} on ${String(processors)} processor${processors === 1 ? '' : 's'}.` : undefined);
