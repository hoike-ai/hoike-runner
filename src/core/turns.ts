/** Takes every one of `names` at once, or waits until it can. Answers what gives them back, or undefined when the wait was given up. */
export type Turns = (names: readonly string[], signal: AbortSignal) => Promise<(() => void) | undefined>;

/** One holder at a time for each name, within this process. All the names are taken at once or none, so two holders can't each have what the other needs. */
export function turns(): Turns {
  const busy = new Set<string>();
  const waiting = new Set<() => void>();
  return async (names, signal) => {
    while (names.some((n) => busy.has(n))) {
      if (signal.aborted) return undefined;
      await new Promise<void>((resolve) => {
        const done = (): void => { waiting.delete(done); signal.removeEventListener('abort', done); resolve(); };
        waiting.add(done);
        signal.addEventListener('abort', done, { once: true });
      });
    }
    if (signal.aborted) return undefined;
    for (const n of names) busy.add(n);
    return () => {
      for (const n of names) busy.delete(n);
      for (const wake of [...waiting]) wake();
    };
  };
}
