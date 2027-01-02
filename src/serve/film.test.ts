import { describe, expect, it } from 'vitest';
import type { Capture } from '../capture/index.js';
import type { JobOf } from '../contract/index.js';
import { startFilm } from './film.js';

describe('the film of a run', () => {
  it('shows nothing of a step that types a saved secret or uses a mail, until it is done', async () => {
    const said: boolean[] = [];
    const capture = { state: 'shown', live: () => undefined, newest: async () => undefined, setSecrets: () => undefined, mark: () => undefined, signIn: (on: boolean) => { said.push(on); }, stop: async () => undefined, discard: async () => undefined } as Capture;
    const events = [
      { kind: 'fill', payload: 'Dune' }, { kind: 'fill', payload: '{{secret.password}}' }, { kind: 'type', payload: '{{inbox.code}}' }, { kind: 'navigate', payload: '{{inbox.link}}' },
      { kind: 'navigate', payload: '{{inbox.link:/verify}}' }, { kind: 'navigate', payload: '/books' },
    ];
    const job = { work: { steps: events.map((event) => ({ event })) } } as unknown as JobOf<'journey'>;
    const film = await startFilm(job, { fps: 5, maxBytes: 1 }, {
      watchFront: () => ({ again: () => undefined, stop: () => undefined }), secrets: () => [], dir: '/nowhere', run: { signal: new AbortController().signal }, start: async () => capture,
    });
    events.forEach((_, i) => { film.stepAt(i, 'started', true); film.stepAt(i, 'acted', true); });
    expect(said.filter((_, i) => i % 2 === 0)).toEqual([false, true, true, true, true, false]);
    expect(said.filter((_, i) => i % 2 === 1)).toEqual(events.map(() => false));
  });
});
