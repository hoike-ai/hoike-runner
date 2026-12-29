import { describe, expect, it } from 'vitest';
import { CONTRACT_VERSION, acceptEvent, readOnlyRules, type FinishedEvent, type Job, type JobEvent } from '../contract/index.js';
import { FixtureDriver, type ReviewCommand, type ReviewCommandResult, type FixtureSpec } from '../core/driver.js';
import { AgentBrowserError, AgentBrowserNotStartedError, AgentBrowserTimeoutError, NativeDialogUnhandledError, PageNotAnsweringError, UnparseableOutputError } from '../medium/browser/cli.js';
import { storeFor } from '../secrets/test-kit.js';
import { browserStopped } from '../session/stopped.js';
import { withSecretPathSegments } from '../replay/scrub.js';
import { makeExecutor } from './execute.js';

// A job the runner's browser could not finish says what stalled (the phase and the address), for how long, and one thing to try. It never says only "(Error)".

const SITE = 'https://books.test';
const spec: FixtureSpec = { start: 'home', states: [{ sig: 'home', url: `${SITE}/`, elements: [{ ref: 'e1', role: 'heading', name: 'Books' }] }], transitions: [] };
type Kind = 'journey' | 'reach' | 'crawl';
const jobOf = (kind: Kind, over: object = {}): Job => ({
  contract: CONTRACT_VERSION, jobId: 'job1', leaseId: 'lease1', kind, capture: 'light', maxSeconds: 60,
  target: { product: { id: 'p' }, environment: { id: 'e', name: 's' }, baseUrl: `${SITE}/start?token=abc`, baseUrls: { web: SITE }, allowedOrigins: [SITE], refusedHosts: [] },
  signIn: { how: 'visitor', role: 'anonymous' }, safety: { writes: 'none', rules: readOnlyRules([SITE]) }, browser: { device: 'Desktop' },
  work: kind === 'reach' ? { role: 'anonymous' } : kind === 'crawl' ? { role: 'anonymous', startUrls: [`${SITE}/`], maxStates: 5, stopWhenFull: true, checks: [] } : { journeyId: 'j', name: 'j', role: 'anonymous', window: {}, templates: { tag: 'hk000001' }, steps: [{ event: { kind: 'navigate', payload: '/' } }], checks: [] },
  ...over,
} as unknown as Job);

/** A browser whose guard answers: a sign-in holds each page to reading, on every runner. */
class Guarded extends FixtureDriver {
  /** The in-page guard: whether the document may write now. */
  private writing = false;
  async reviewBatch(commands: readonly ReviewCommand[]): Promise<ReviewCommandResult[]> {
    for (const c of commands) if (c.kind === 'eval' && c.script.includes('signIn')) this.writing = !c.script.includes('signIn("")');
    return commands.map(() => ({ ok: true, value: this.writing }));
  }
}

async function end(change: (d: FixtureDriver) => void, o: { kind?: Kind; job?: object; site?: FixtureSpec; load?: number; emit?: (e: JobEvent) => Promise<void> } = {}): Promise<FinishedEvent> {
  const events: JobEvent[] = [];
  const driver = new Guarded(o.site ?? spec);
  change(driver);
  const execute = makeExecutor({
    keyType: 'customer', version: '1.0.0', env: {}, secrets: storeFor([SITE], { owner_password: 'hunter2' }), lookup: async () => [{ address: '93.184.216.34', family: 4 }], createDriver: () => driver, load: () => ({ load: o.load ?? 1, processors: 10 }),
  });
  await execute(jobOf(o.kind ?? 'journey', o.job), {
    emit: async (e) => { await o.emit?.(e); events.push(e); }, signal: new AbortController().signal, lost: false, exchange: async () => ({ state: 'lost', commands: [] }),
  });
  const last = events.at(-1) as FinishedEvent;
  expect(acceptEvent(JSON.parse(JSON.stringify(last)))).toMatchObject({ ok: true });
  expect(JSON.stringify(last)).not.toContain('token');
  expect(last.summary.reason ?? '').not.toMatch(/\(Error\)/);
  return last;
}
/** Opening the app's own address fails like this; the blank page the browser starts on opens. */
const opening = (err: Error) => (d: FixtureDriver): void => {
  const open = d.open.bind(d);
  d.open = async (url) => { if (url !== 'about:blank') throw err; await open(url); };
};
const starting = (err: Error) => (d: FixtureDriver): void => { d.open = async () => { throw err; }; };

describe('a job the browser stopped', () => {
  it('says that the browser did not start, for how long, and that the computer was busy', async () => {
    const { summary } = await end(starting(new AgentBrowserTimeoutError('open', 30_000)), { load: 63 });
    expect(summary).toMatchObject({ error: 'runner_error' });
    expect(summary.reason).toMatch(/^Chrome did not start on the runner’s computer: no answer within 30 seconds\. That computer was very busy: load 63 on 10 processors\. /);
    expect(summary.reason).toMatch(/run it again\.$/);
  });

  it.each<[string, (d: FixtureDriver) => void]>([
    ['did not open', opening(new Error('odd'))],
    ['could not be run', starting(new AgentBrowserNotStartedError('ENOENT'))],
    ['kept changing', (d) => { let n = 0; const read = d.snapshot.bind(d); d.snapshot = async () => ({ ...(await read()), sig: String(++n) }); }],
    ['safety rules could not be set up', (d) => { d.guardRequests = async () => ({ applied: false }); }],
  ])('gives the numbers of a busy computer whatever stopped it: %s', async (words, change) => {
    const busy = await end(change, { load: 11 });
    expect(busy.summary.reason).toContain(words);
    expect(busy.summary.reason!.match(/That computer was very busy: load 11 on 10 processors\./g)).toHaveLength(1);
    expect((await end(change, { load: 10 })).summary.reason).not.toContain('busy');
  });

  it('says so without the load when the computer was not busy', async () => {
    const { summary } = await end(starting(new AgentBrowserTimeoutError('open', 30_000)));
    expect(summary.reason).toBe('Chrome did not start on the runner’s computer: no answer within 30 seconds. Check that Chrome opens there, then run it again.');
  });

  it('says that agent-browser could not be started at all', async () => {
    const { summary } = await end(starting(new AgentBrowserNotStartedError('ENOENT')));
    expect(summary.reason).toContain('agent-browser, the program that drives Chrome, could not be run (ENOENT)');
    expect(summary.reason).toContain('Run the runner’s setup command again');
  });

  it('names the address that did not finish opening', async () => {
    const { summary } = await end(opening(new AgentBrowserTimeoutError('open', 30_000)));
    expect(summary.reason).toMatch(/^https:\/\/books\.test\/start did not finish opening: no answer within 30 seconds\. /);
  });

  it('says in words what the browser’s network error means', async () => {
    const { summary } = await end(opening(new Error('agent-browser exited with exit code 1: {"error":"Navigation failed: net::ERR_CONNECTION_REFUSED at https://books.test/start?token=abc"}')));
    expect(summary.reason).toContain('https://books.test/start did not open: nothing is listening there (net::ERR_CONNECTION_REFUSED).');
  });

  it('names the phase when the page stopped answering while it was read', async () => {
    const { summary } = await end((d) => { d.snapshot = async () => { throw new NativeDialogUnhandledError('snapshot', 13_000); }; });
    expect(summary.reason).toMatch(/^The page at https:\/\/books\.test\/start stopped answering while it was read: no answer within 13 seconds/);
  });

  it('puts a page that stopped answering down to the busy computer, with the load of when it stalled, and names a dialog only when one was seen', async () => {
    const stuck = (err: Error) => (d: FixtureDriver): void => { d.snapshot = async () => { throw err; }; };
    const { summary } = await end(stuck(new PageNotAnsweringError('snapshot', 53_000, { load: 296, processors: 10 })), { load: 12 });
    expect(summary.reason).toBe('The page at https://books.test/start stopped answering while it was read: no answer within 53 seconds. That computer was very busy: load 296 on 10 processors. Close what keeps it busy, then run it again.');
    const calm = await end(stuck(new PageNotAnsweringError('snapshot', 13_000)));
    expect(calm.summary.reason).not.toMatch(/dialog|busy/);
    expect((await end(stuck(new NativeDialogUnhandledError('snapshot', 13_000)))).summary.reason).toContain('no answer within 13 seconds (the page had raised a dialog).');
  });

  it('names a page that never settles', async () => {
    let n = 0;
    const { summary } = await end((d) => { const read = d.snapshot.bind(d); d.snapshot = async () => ({ ...(await read()), sig: String(++n) }); });
    expect(summary.reason).toContain('https://books.test/start opened, but it kept changing');
  });

  it('says that a guard was missing', async () => {
    const { summary } = await end((d) => { d.guardRequests = async () => ({ applied: false }); });
    expect(summary.reason).toContain('Chrome started, but its safety rules could not be set up: the guard that stops writes could not be installed.');
  });

  it('an error nobody expected still names the phase, and gives its type alone', async () => {
    for (const change of [opening, starting]) {
      const { summary } = await end(change(new TypeError('odd thing at wss://books.test/x?token=abc')));
      expect(summary.reason).toContain('an error the runner did not expect (TypeError).');
      expect(summary.reason).not.toContain('odd thing');
    }
    const { summary } = await end(opening(new UnparseableOutputError(30)));
    expect(summary.reason).toContain('https://books.test/start did not open: an error the runner did not expect (UnparseableOutputError).');
  });

  it('an unexpected error while steps run keeps its words to itself: they could hold what a step typed', async () => {
    const { summary } = await end((d) => { d.viewport = (() => { throw new TypeError('typed hunter2'); }) as never; });
    expect(summary.reason).toContain('The browser stopped while it worked on https://books.test/: an error the runner did not expect (TypeError).');
    expect(summary.reason).not.toContain('hunter2');
  });

  it('does not blame the browser when a result could not be sent', async () => {
    let failedOnce = false;
    const { summary } = await end(() => undefined, { emit: async (e) => { if (e.type === 'started' && !failedOnce) { failedOnce = true; throw new Error('413'); } } });
    expect(summary.reason).toMatch(/^The runner could not send a result of this job to Hoʻike/);
  });
});

describe('a job the browser stopped while it ran', () => {
  const linked: FixtureSpec = {
    start: 'home', transitions: [{ fromSig: 'home', eventKind: 'click', targetRef: 'e2', toSig: 'more' }],
    states: [
      { sig: 'home', url: `${SITE}/`, elements: [{ ref: 'e1', role: 'heading', name: 'Books' }, { ref: 'e2', role: 'link', name: 'More' }] },
      { sig: 'more', url: `${SITE}/more`, elements: [{ ref: 'e1', role: 'heading', name: 'More' }] },
    ],
  };
  /** From the first click on, the browser answers nothing. */
  const stuckAtClick = (d: FixtureDriver): void => {
    let stuck = false;
    const read = d.snapshot.bind(d);
    d.snapshot = async () => { if (stuck) throw new AgentBrowserTimeoutError('snapshot', 30_000); return read(); };
    const act = d.dispatch.bind(d);
    d.dispatch = async (e) => { if (e.kind !== 'click') return act(e); stuck = true; throw new AgentBrowserTimeoutError('find', 30_000); };
  };

  it('a crawl says which page it was on, and that it was the click', async () => {
    const { summary } = await end(stuckAtClick, { kind: 'crawl', site: linked });
    expect(summary.error).toBe('start_failed');
    expect(summary.reason).toMatch(/^The click on the page at https:\/\/books\.test\/ did not finish: no answer within 30 seconds\./);
  });

  it('a crawl whose browser fails keeps the browser’s own words to itself', async () => {
    let opens = 0;
    const { summary } = await end((d) => {
      const open = d.open.bind(d);
      d.open = async (url) => { if (url !== 'about:blank' && ++opens > 1) throw new Error('agent-browser exited with exit code 1: <input value=hunter3>'); await open(url); };
    }, { kind: 'crawl' });
    expect(summary).toMatchObject({ error: 'start_failed' });
    expect(summary.reason).toContain('https://books.test/ did not open: an error the runner did not expect.');
  });

  const signIn = {
    how: 'recipe', role: 'owner', origins: [], doneWhen: [{ kind: 'text', contains: 'Never there' }],
    steps: [{ event: { kind: 'navigate', payload: '/' } }, { event: { kind: 'click' }, targetName: 'More' }, { event: { kind: 'fill', payload: '{{secret.owner_password}}' }, targetName: 'Password' }],
  };
  it('a sign-in says at which step the browser stalled, in no words of the browser’s', async () => {
    const job = { signIn, secrets: ['owner_password'], work: { ...jobOf('journey').work, role: 'owner' } };
    const click = await end(stuckAtClick, { job, site: linked });
    expect(click.summary.error).toBe('runner_error');
    expect(click.summary.reason).toMatch(/^The sign-in as owner at https:\/\/books\.test\/start stopped at step 2: no answer within 30 seconds\./);
    let reads = 0;
    const read = await end((d) => { const was = d.snapshot.bind(d); d.snapshot = async () => { if (++reads > 0) throw new Error('page says hunter3'); return was(); }; }, { job });
    expect(read.summary.reason).toMatch(/stopped at step 1: an error the runner did not expect\./);
    expect(read.summary.reason).not.toContain('hunter3');
  });
});

describe('a step the browser failed', () => {
  const more: FixtureSpec = {
    start: 'home', transitions: [{ fromSig: 'home', eventKind: 'click', targetRef: 'e2', toSig: 'home' }],
    states: [{ sig: 'home', url: `${SITE}/`, elements: [{ ref: 'e1', role: 'heading', name: 'Books' }, { ref: 'e2', role: 'link', name: 'More' }] }],
  };
  /** What a browser could say: what the page shows, and an address with a ticket in it. */
  const leaky = (): Error => new AgentBrowserError('Dear Leilani, your balance is $12 wss://live.books.test/socket?ticket=tk_9981');
  const LEAKS = /Leilani|balance|ticket|tk_9981|wss:/;
  const steps = [{ event: { kind: 'navigate', payload: '/' } }, { event: { kind: 'click' }, targetName: 'More' }, { event: { kind: 'click' }, targetName: 'More' }];
  const work = (over: object = {}): object => ({ ...jobOf('journey').work, steps, ...over });
  const clickFails = (d: FixtureDriver): void => { const act = d.dispatch.bind(d); d.dispatch = async (e) => { if (e.kind === 'click') throw leaky(); await act(e); }; };
  /** The page can be read until the first click is done. */
  const lostAfterClick = (d: FixtureDriver): void => {
    let lost = false;
    const read = d.snapshot.bind(d);
    d.snapshot = async () => { if (lost) throw leaky(); return read(); };
    const act = d.dispatch.bind(d);
    d.dispatch = async (e) => { await act(e); lost ||= e.kind === 'click'; };
  };
  const all = async (change: (d: FixtureDriver) => void, job: object): Promise<{ last: FinishedEvent; events: JobEvent[] }> => {
    const events: JobEvent[] = [];
    const last = await end(change, { job, site: more, emit: async (e) => { events.push(e); } });
    expect(JSON.stringify(events)).not.toMatch(LEAKS);
    return { last, events };
  };
  const stepsOf = (events: JobEvent[]) => events.filter((e) => e.type === 'step');

  it('a sign-in names the step, the action and the error’s type', async () => {
    const signIn = { how: 'recipe', role: 'owner', origins: [], doneWhen: [{ kind: 'text', contains: 'Never there' }], steps: [...steps.slice(0, 2), { event: { kind: 'fill', payload: '{{secret.owner_password}}' }, targetName: 'Password' }] };
    const { last } = await all(clickFails, { signIn, secrets: ['owner_password'], work: work({ role: 'owner' }) });
    expect(last.summary).toMatchObject({ error: 'sign_in_failed' });
    expect(last.summary.reason).toMatch(/^The sign-in did not work at step 2 of 3 \(.*More.*\): step could not be performed: an error the runner did not expect \(AgentBrowserError\)\.$/);
  });

  it('a journey step says the same, in its reason, its differences and its action’s error', async () => {
    const { last, events } = await all(clickFails, { work: work() });
    const said = 'step could not be performed: an error the runner did not expect (AgentBrowserError)';
    expect(last.status).toBe('failed');
    expect(stepsOf(events)[1]).toMatchObject({ status: 'fail', reason: said, actionError: said, diffs: [{ message: said }] });
  });

  it('a run whose page can’t be read any more says so in its summary and in every step left', async () => {
    const { last, events } = await all(lostAfterClick, { work: work() });
    const said = 'the page could not be read: an error the runner did not expect (AgentBrowserError)';
    expect(last.summary.ended).toBe(said);
    expect(stepsOf(events).at(-1)).toMatchObject({ step: 2, status: 'fail', reason: said, diffs: [{ actual: said, message: `no usable page: ${said}` }] });
  });

  it('a step that is only replayed, and a save point that does not open, keep them out of the run’s reason', async () => {
    const replayed = await all(clickFails, { work: work({ window: { from: 2 } }) });
    expect(replayed.last.summary).toMatchObject({ replayFailedAt: 1, reason: 'an error the runner did not expect (AgentBrowserError)' });
    const lost = await all(lostAfterClick, { work: work({ window: { from: 2 } }) });
    expect(lost.last.summary).toMatchObject({ replayFailedAt: 1, reason: expect.stringMatching(/^the page could not be read: /) });
    const saved = steps.map((s, i) => (i === 0 ? { ...s, savePoint: { url: '/saved', route: '/saved' } } : s));
    const point = await all((d) => { const open = d.open.bind(d); d.open = async (url) => { if (url.endsWith('/saved')) throw leaky(); await open(url); }; }, { work: work({ steps: saved, window: { from: 1 } }) });
    expect(point.last.summary).toMatchObject({ error: 'save_point_unreachable', reason: 'the save point could not be opened: an error the runner did not expect (AgentBrowserError)' });
  });

  it('a picture that could not be taken has only the error’s type', async () => {
    const { events } = await all((d) => { (d as { screenshot?: unknown }).screenshot = async () => { throw leaky(); }; }, { work: work() });
    expect(stepsOf(events)[0]).toMatchObject({ picture: { kept: 'none', reason: 'an error the runner did not expect (AgentBrowserError)' } });
  });
});

describe('the address in a reason', () => {
  it('shows a hidden segment as … and no mark of Hoʻike’s own', () => {
    const { message } = withSecretPathSegments(['invite'], () => browserStopped(new AgentBrowserTimeoutError('open', 30_000), { phase: 'open', since: Date.now(), address: `${SITE}/invite/ab12`, load: () => ({ load: 1, processors: 10 }) }));
    expect(message).toMatch(/^https:\/\/books\.test\/invite\/… did not finish opening/);
  });
});

describe('what the page was waiting for', () => {
  const doing = { phase: 'open' as const, since: Date.now() - 25_000, address: `${SITE}/`, load: () => ({ load: 63, processors: 10 }) };
  it('is named, and is what to look at, however busy the computer is', () => {
    const { message } = browserStopped(new AgentBrowserTimeoutError('open', 30_000), { ...doing, waiting: [{ address: 'https://cdn.test', ms: 24_000 }] });
    expect(message).toContain('https://cdn.test had not answered for 24 seconds. That computer was very busy: load 63 on 10 processors. Open https://cdn.test in a browser on that computer');
  });
  it('is not blamed when it was asked a moment ago', () => {
    const { message } = browserStopped(new AgentBrowserTimeoutError('open', 30_000), { ...doing, waiting: [{ address: 'https://cdn.test', ms: 200 }] });
    expect(message).not.toContain('cdn.test');
    expect(message).toMatch(/Close what keeps it busy, then run it again\.$/);
  });
});

describe('a reach check the browser could not finish', () => {
  it('says that the address did not finish opening, not that nothing answered', async () => {
    const got = await end(opening(new AgentBrowserTimeoutError('open', 30_000)), { kind: 'reach' });
    expect(got).toMatchObject({ status: 'failed', reach: { ok: false } });
    expect(got.reach!.reason).toMatch(/^https:\/\/books\.test\/start did not finish opening: no answer within 30 seconds\./);
  });

  it('says the same when agent-browser gave up before the runner did', async () => {
    const gaveUp = new Error('agent-browser exited with exit code 1: {"success":false,"error":"Operation timed out. The page may still be loading or the element may not exist."}');
    for (const kind of ['reach', 'journey'] as const) {
      const got = await end(opening(gaveUp), { kind });
      expect(got.reach?.reason ?? got.summary.reason).toMatch(/^https:\/\/books\.test\/start did not finish opening: no answer within /);
    }
  });

  it('has reached a page that keeps changing', async () => {
    let n = 0;
    const got = await end((d) => { const read = d.snapshot.bind(d); d.snapshot = async () => ({ ...(await read()), sig: String(++n) }); }, { kind: 'reach' });
    expect(got.reach).toMatchObject({ ok: true });
  });

  it('says what stalled when Chrome never started', async () => {
    const got = await end(starting(new AgentBrowserTimeoutError('open', 30_000)), { kind: 'reach', load: 63 });
    expect(got.summary.reason).toContain('Chrome did not start on the runner’s computer');
  });
});
