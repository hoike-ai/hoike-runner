// How many jobs a runner holds at once, shared by every product it serves: each claim takes a place first, a job keeps it until it is over, and an answer with no job gives it
// back. Places are handed out in the order they were asked for, so no product waits behind another for long. An update takes the whole runner: nothing more is taken from when
// it asks until it is done, and it starts once every job is over.
// A window that a person signs in at holds no place, because it waits for them and not for this computer: the jobs go on beside it. There is one at a time, and an update waits for it.

export class Pool {
  private used = 0;
  private readonly waiting: Array<() => void> = [];
  private closed = false;
  private windowFor: string | undefined;
  private turn: Promise<void> = Promise.resolve();
  /** The claim loops sharing it. */
  loops = 0;

  constructor(readonly size: number) {
    if (!Number.isInteger(size) || size < 1) throw new Error('A pool holds at least one job.');
  }

  /** The places nobody holds. */
  get free(): number { return this.size - this.used; }
  /** Whether no job is held, no window is open, and no claim is out. */
  get idle(): boolean { return this.used === 0 && this.windowFor === undefined; }
  /** The role that a person is signing in as at the window open now. */
  get window(): string | undefined { return this.windowFor; }

  /** The caller's job opens the window: it gives its place back, and ends with `closeWindow` instead of `release`. False, with the place still held, when one is open already. */
  openWindow(role: string): boolean {
    if (this.windowFor !== undefined) return false;
    this.windowFor = role;
    this.release();
    return true;
  }

  closeWindow(): void {
    this.windowFor = undefined;
    this.next();
  }

  /** Takes a place, waiting for one. False when `signal` aborted first. */
  acquire(signal: AbortSignal): Promise<boolean> {
    if (signal.aborted) return Promise.resolve(false);
    if (!this.closed && this.used < this.size && this.waiting.length === 0) { this.used++; return Promise.resolve(true); }
    return new Promise((resolve) => {
      const take = (): void => { signal.removeEventListener('abort', give); this.used++; resolve(true); };
      const give = (): void => {
        const i = this.waiting.indexOf(take);
        if (i >= 0) this.waiting.splice(i, 1);
        resolve(false);
      };
      this.waiting.push(take);
      signal.addEventListener('abort', give, { once: true });
    });
  }

  release(): void {
    this.used = Math.max(0, this.used - 1);
    this.next();
  }

  private next(): void {
    while (!this.closed && this.used < this.size && this.waiting.length > 0) this.waiting.shift()!();
    if (this.idle) for (const r of this.drained.splice(0)) r();
  }

  private readonly drained: Array<() => void> = [];

  /** Runs `fn` with the whole runner to itself: nothing is taken meanwhile, and it starts once every place is given back. One at a time. */
  async alone<T>(fn: () => Promise<T>): Promise<T> {
    const before = this.turn;
    let done!: () => void;
    this.turn = new Promise((r) => { done = r; });
    await before;
    this.closed = true;
    try {
      if (!this.idle) await new Promise<void>((r) => { this.drained.push(r); });
      return await fn();
    } finally {
      this.closed = false;
      done();
      this.next();
    }
  }
}
