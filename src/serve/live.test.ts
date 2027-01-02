import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CapturedFrame, CaptureState } from '../capture/index.js';
import type { LiveResponse } from '../contract/index.js';
import { RequestRefused, Unavailable } from './client.js';
import { startLive, type Live, type LiveMessage } from './live.js';

// The runner's half of a live view, against a Hoʻike the test plays.

const active = (watching: boolean): LiveResponse => ({ state: 'active', watching });
const settle = (): Promise<unknown> => vi.advanceTimersByTimeAsync(0);

describe('startLive', () => {
  let live: Live;
  /** The runner's open question, and how it is answered. */
  let question: { watching: boolean; answer: (a: LiveResponse) => void; fail: (e: Error) => void } | undefined;
  let asked: boolean[];
  let sent: LiveMessage[];
  /** How a picture's post ends. Absent: answered at once. */
  let post: (() => Promise<LiveResponse>) | undefined;
  let newest: CapturedFrame | undefined;
  let state: CaptureState;
  let on: boolean[];
  const frame = (seq: number): CapturedFrame => ({ seq, at: seq * 100, width: 10, height: 10, jpeg: new Uint8Array([seq]) });
  const capture = { live: (x: boolean) => { on.push(x); }, newest: async () => newest, get state() { return state; } };
  const shown = () => sent.map((m) => [m.seq, m.state, m.picture?.[0]]);

  const begin = (o: { state?: CaptureState; film?: boolean; frameBytes?: number } = {}): void => {
    live = startLive({
      ask: (watching, signal) => { asked.push(watching); return new Promise((answer, fail) => { question = { watching, answer, fail }; signal.addEventListener('abort', () => fail(new Error('stopped'))); }); },
      send: async (m) => { sent.push(m); return post !== undefined ? post() : active(true); },
    }, { ...(o.state !== undefined ? { state: o.state } : {}), ...(o.frameBytes !== undefined ? { frameBytes: o.frameBytes } : {}) });
    if (o.film !== false) live.film(capture);
  };
  const watch = async (yes: boolean): Promise<void> => { question!.answer(active(yes)); await settle(); };
  beforeEach(() => { vi.useFakeTimers(); [asked, sent, on, post, newest, state, question] = [[], [], [], undefined, undefined, 'shown', undefined]; });
  afterEach(() => { live.stop(); vi.useRealTimers(); });

  it('sends nothing while nobody watches, and stops when nobody does any more', async () => {
    begin();
    for (let i = 1; i < 5; i += 1) live.onFrame(frame(i));
    live.onState('held');
    await settle();
    expect(sent).toEqual([]);
    live.onState('shown');
    await watch(true);
    live.onFrame(frame(6));
    await settle();
    expect(shown()).toEqual([[1, 'shown', 6]]);
    await watch(false);
    live.onFrame(frame(7));
    await settle();
    expect(sent).toHaveLength(1);
    expect([asked, on]).toEqual([[false, true, false], [true, false]]);
  });

  it('sends the newest picture at once when somebody begins to watch a page that stands still', async () => {
    begin();
    newest = frame(3);
    await watch(true);
    expect(shown()).toEqual([[1, 'shown', 3]]);
    // The capture tells of it too: it goes once.
    live.onFrame(frame(3));
    await settle();
    expect(sent).toHaveLength(1);
    await watch(false);
    await vi.advanceTimersByTimeAsync(1_000);
    await watch(true);
    expect(shown()).toEqual([[1, 'shown', 3], [2, 'shown', 3]]);
  });

  it('while a picture is held back it sends the last clean one and says that it is held', async () => {
    begin();
    state = 'held';
    newest = frame(3);
    live.onState('held');
    await watch(true);
    expect(shown()).toEqual([[1, 'shown', 3], [2, 'held', undefined]]);
    // Free again with the page as it was: the picture goes again, which says so.
    live.onState('shown');
    await settle();
    expect(shown().at(-1)).toEqual([3, 'shown', 3]);
  });

  it('says that the run signs in before there is a film, and nothing of the page', async () => {
    begin({ state: 'sign_in', film: false });
    await watch(true);
    expect(shown()).toEqual([[1, 'sign_in', undefined]]);
    newest = frame(1);
    live.film(capture);
    await settle();
    expect(shown().at(-1)).toEqual([2, 'shown', 1]);
    expect(on).toEqual([true]);
    // A picture that waited is not sent once the run signs in again.
    let free: (a: LiveResponse) => void = () => undefined;
    post = () => new Promise((r) => { free = r; });
    live.onFrame(frame(2));
    live.onFrame(frame(3));
    live.onState('sign_in');
    post = undefined;
    free(active(true));
    await settle();
    expect(shown().slice(2)).toEqual([[3, 'shown', 2], [4, 'sign_in', undefined]]);
  });

  it('a run whose film did not start says that there is no picture', async () => {
    begin({ film: false });
    live.film(undefined);
    await watch(true);
    expect(shown()).toEqual([[1, 'none', undefined]]);
  });

  it('never sends a picture that is too large: it says once that there is none, until one fits', async () => {
    begin({ frameBytes: 2 });
    await watch(true);
    newest = { ...frame(1), jpeg: new Uint8Array(3) };
    live.onFrame(newest);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(shown()).toEqual([[1, 'none', undefined]]);
    live.onFrame({ ...frame(2), jpeg: new Uint8Array([2, 2]) });
    await settle();
    expect(shown().at(-1)).toEqual([2, 'shown', 2]);
  });

  it('has one on its way at a time, and a newer one takes the place of the one that waits', async () => {
    begin();
    await watch(true);
    const free: Array<(a: LiveResponse) => void> = [];
    post = () => new Promise((r) => { free.push(r); });
    for (let i = 1; i < 6; i += 1) live.onFrame(frame(i));
    await settle();
    expect(shown()).toEqual([[1, 'shown', 1]]);
    free[0]!(active(true));
    await settle();
    expect(shown()).toEqual([[1, 'shown', 1], [2, 'shown', 5]]);
  });

  it('lets a picture go that did not get there, and sends what there is then a second later', async () => {
    begin();
    newest = frame(4);
    post = async () => { throw new Unavailable('status 429'); };
    await watch(true);
    expect(sent).toHaveLength(1);
    post = undefined;
    await vi.advanceTimersByTimeAsync(900);
    expect(sent).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(200);
    expect(shown().at(-1)).toEqual([2, 'shown', 4]);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(sent).toHaveLength(2);
  });

  it('an answer that did not come means nobody watches, until the next says so', async () => {
    begin();
    newest = frame(1);
    await watch(true);
    question!.fail(new Unavailable('network'));
    await settle();
    live.onFrame(frame(2));
    await vi.advanceTimersByTimeAsync(1_000);
    expect(sent).toHaveLength(1);
    expect(asked).toEqual([false, true, false]);
    newest = frame(2);
    await watch(true);
    expect(shown().at(-1)).toEqual([2, 'shown', 2]);
  });

  it('asks no more than once a second when its questions are answered at once', async () => {
    begin();
    for (let i = 0; i < 20; i += 1) await watch(false);
    expect(asked).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(asked).toHaveLength(2);
  });

  it('ends with the job, whoever says so first', async () => {
    for (const end of [() => live.stop(), () => question!.answer({ state: 'lost', watching: false }), () => question!.fail(new RequestRefused(400, 'invalid_request'))]) {
      [asked, sent] = [[], []];
      begin();
      await watch(true);
      end();
      await settle();
      live.onFrame(frame(9));
      await vi.advanceTimersByTimeAsync(30_000);
      expect(sent).toEqual([]);
      expect(asked).toEqual([false, true]);
    }
  });
});
