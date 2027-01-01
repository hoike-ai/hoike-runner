import type { RunnerKeyType } from '../contract/index.js';
import { AgentBrowserNotStartedError, AgentBrowserTimeoutError, BrowserStuckError, NativeDialogUnhandledError, StreamNotClosedError } from '../medium/browser/cli.js';
import { PageUnsettledError } from '../medium/browser/settle.js';
import type { BrowserDriver } from '../core/driver.js';
import { crowdedAt, loadNow, type Load } from '../core/load.js';
import { RunnerSaid } from '../core/runner-said.js';
import { forwardOptional } from '../medium/browser/forward.js';
import { plainAddresses, sentElsewhere, withoutQuery } from '../net/refused-address.js';
import { redactText, scrubAddress, withoutMarks } from '../replay/scrub.js';
import { OutsideEnvironmentError, isGuardRefusal } from '../screens/origin-guard.js';
import { RequestRefused, Unavailable } from '../serve/client.js';
import { netWords, ranOutOfTime, seconds, unexpected } from '../steps/plain-error.js';

export { crowdedAt, loadNow, ranOutOfTime, type Load };

// Why the runner's browser could not go on with a job, for whoever reads the run: what stalled (the phase and the address), for how long, and one thing to try.
// "The browser stopped this job (Error)" said none of it, and cost its first reader three hours (December 28, 2026).

/** What the browser was being used for. `setup`: its device, its blocked addresses and its guards. `open`: the job's own address. `run`: the job's work, on pages already open. */
export type Phase = 'start' | 'setup' | 'sign_in' | 'open' | 'run';

export interface Doing {
  phase: Phase;
  /** When the phase began. */
  since: number;
  /** The address it was about. */
  address?: string | undefined;
  /** The role that signs in, and the step of the sign-in it was at, from 1. */
  role?: string | undefined;
  step?: number | undefined;
  /** What a sign-in says of the calls that were stopped on the way, as sentences. */
  calls?: string | undefined;
  /** What was being done to the page (`Watch.where`). */
  action?: string | undefined;
  keyType?: RunnerKeyType | undefined;
  /** What the session's proxy still waited for (`NetworkFence.waiting`), the longest wait first. */
  waiting?: ReadonlyArray<{ address: string; ms: number }> | undefined;
  /** A seam for tests. */
  load?: (() => Load) | undefined;
}

/** The browser could not go on. The message is the whole reason, in sentences. `cause` is the error itself, for this computer's log alone. */
export class BrowserStopped extends Error {
  constructor(readonly phase: Phase, message: string, cause?: unknown) { super(message, { cause }); this.name = 'BrowserStopped'; }
}

/** A rule the browser could not be held to. */
export class NotHeld extends RunnerSaid {
  constructor(message: string) { super(message); this.name = 'NotHeld'; }
}

/** An event of the job that Hoʻike did not take: nothing the browser did. */
export class NotSent extends Error {
  constructor(cause: unknown) {
    super(`The runner could not send a result of this job to Hoʻike: ${whySent(cause)}. Check the internet connection of the runner’s computer, then run it again.`, { cause });
    this.name = 'NotSent';
  }
}

const sentence = (s: string): string => `${s.replace(/[\s.]+$/, '')}.`;

/** Words the runner wrote itself, fit to be read by anyone who sees the run: no address keeps its query. */
const said = (text: string): string => redactText(plainAddresses(text.replace(/\p{C}+/gu, ' ')), 300).trim().replace(/\.+$/, '');

const whySent = (err: unknown): string => (err instanceof Unavailable || err instanceof RequestRefused ? said(err.message) : unexpected(err));

/** What the error is, as the words after a colon, and whether it is a wait that ran out. */
function cause(err: unknown, took: number): { why: string; waited?: true; net?: true } {
  if (err instanceof AgentBrowserTimeoutError) return { why: `no answer within ${seconds(err.timeoutMs)}`, waited: true };
  if (err instanceof BrowserStuckError) {
    return { why: `no answer within ${seconds(err.waitedMs)}${err instanceof NativeDialogUnhandledError ? ' (the page had raised a dialog)' : ''}`, waited: true };
  }
  if (err instanceof AgentBrowserNotStartedError) return { why: `agent-browser, the program that drives Chrome, could not be run (${err.code})` };
  if (ranOutOfTime(err)) return { why: `no answer within ${seconds(took)}`, waited: true };
  const net = netWords(err);
  if (net !== undefined) return { why: net, net: true };
  if (err instanceof OutsideEnvironmentError) return { why: sentElsewhere(err.url).replace(/\.$/, '') };
  if (err instanceof RunnerSaid || isGuardRefusal(err)) return { why: said((err as Error).message) };
  return { why: unexpected(err) };
}

/** What was done to a page, as the start of a sentence, by the kind of step or the browser's own command. */
const ACTS: Readonly<Record<string, string>> = {
  click: 'The click', dblclick: 'The double click', fill: 'Typing', type: 'Typing', press: 'The key press', select: 'The choice from a list', check: 'Ticking a box', uncheck: 'Clearing a box',
  hover: 'Pointing at an element', scroll: 'Scrolling', back: 'Going back', forward: 'Going forward',
};

/** Where the browser was, for the reason of a job that stops while it runs. */
export interface Where { address?: string | undefined; action?: string | undefined; since?: number | undefined }
export interface Watch {
  driver: BrowserDriver;
  /** Where it was when this error came, and what it was doing then. For an error of anything else: the page it is on. */
  where(err?: unknown): Where;
}

/** Keeps the address the browser is on, or was sent to, and for each error of a command what that command was. */
export function watched(inner: BrowserDriver): Watch {
  let address: string | undefined;
  const failed = new WeakMap<object, Where>();
  const at = (url: unknown): void => { if (typeof url === 'string' && /^https?:/i.test(url)) address = url; };
  const noting = async <T>(action: string | undefined, work: () => Promise<T>): Promise<T> => {
    const since = Date.now();
    try {
      return await work();
    } catch (err) {
      if (typeof err === 'object' && err !== null) failed.set(err, { address, action, since });
      throw err;
    }
  };
  return {
    driver: {
      applyAuth: (state) => inner.applyAuth(state), close: () => inner.close(), ...forwardOptional(inner),
      open: (url) => { at(url); return noting('open', () => inner.open(url)); },
      snapshot: (opts) => noting(undefined, async () => { const snap = await inner.snapshot(opts); at(snap.url); return snap; }),
      dispatch: (event) => { if (event.kind === 'navigate') at(event.payload); return noting(event.kind === 'navigate' ? 'open' : event.kind, () => inner.dispatch(event)); },
    },
    where: (err) => (typeof err === 'object' && err !== null ? failed.get(err) : undefined) ?? { address },
  };
}

export function browserStopped(err: unknown, doing: Doing): BrowserStopped {
  const { phase } = doing;
  const hosted = doing.keyType === 'hosted';
  const there = hosted ? 'on Hoʻike’s runner' : 'on the runner’s computer';
  const at = doing.address === undefined ? 'the app' : withoutQuery(withoutMarks(scrubAddress(doing.address)));
  const took = Date.now() - doing.since;
  const { why, waited, net } = cause(err, took);
  const after = waited === undefined && took >= 1000 ? ` after ${seconds(took)}` : '';
  const again = hosted ? 'Run it again, and tell Hoʻike if it keeps happening.' : undefined;
  const tell = (...parts: Array<string | undefined>): BrowserStopped => new BrowserStopped(phase, parts.filter((p) => p !== undefined).join(' ').slice(0, 500) + (doing.calls ?? ''), err);

  // The numbers are said of any stop. Only a wait that ran out on a very busy computer is put down to it, in what to try.
  // A page that was given up on has the numbers of when it stalled.
  const now = (err instanceof BrowserStuckError ? err.load : undefined) ?? (doing.load ?? loadNow)();
  const crowded = hosted ? undefined : crowdedAt(now);
  const busy = waited === true && !hosted && now.load > now.processors * 1.5;

  // The runner's own sentences: Chrome did start, so nothing of the words below fits.
  if (err instanceof StreamNotClosedError) return tell(err.message, crowded, again ?? 'Run it again. If it says this twice, run hoike-runner update there.');

  if (err instanceof PageUnsettledError) {
    return tell(`${at} opened, but it kept changing for ${seconds(took)}, so no step could start.`, crowded, 'Look for something on that page that never stops moving, such as a clock or a carousel, or give the environment another start address.');
  }
  if (err instanceof AgentBrowserNotStartedError) return tell(`The browser did not start ${there}: ${why}.`, crowded, again ?? 'Run the runner’s setup command again there: it installs that program.');

  const calmer = 'Close what keeps it busy, then run it again.';

  if (phase === 'start') return tell(`Chrome did not start ${there}${after}: ${why}.`, crowded, again ?? (busy ? calmer : 'Check that Chrome opens there, then run it again.'));
  if (phase === 'setup') return tell(sentence(`Chrome started, but its safety rules could not be set up${after}: ${why}`), crowded, again ?? (busy ? calmer : 'Run it again. If it says this twice, run hoike-runner update there.'));

  // The address the page itself was waiting for says more than the page's own.
  const held = waited === true ? doing.waiting?.find((w) => w.ms >= 1000) : undefined;
  const holding = held === undefined ? undefined : `${held.address} had not answered for ${seconds(held.ms)}.`;
  const look = `Open ${held?.address ?? at} in a browser ${hosted ? 'of your own' : 'on that computer'}: if it is slow there too, the app is what is slow. Then run it again.`;
  const next = busy && held === undefined ? calmer : waited === true ? look : net === true ? `Check that the app is running and that the address opens in a browser ${hosted ? 'from the internet' : 'on that computer'}, then run it again.` : again ?? 'Run it again. If it says this twice, open that address in a browser on that computer.';

  if (phase === 'sign_in') return tell(`The sign-in${doing.role !== undefined ? ` as ${doing.role}` : ''} at ${at} stopped${doing.step !== undefined ? ` at step ${String(doing.step)}` : ''}${after}: ${why}.`, holding, crowded, next);
  // The commands after an address has opened act on its page, or read it.
  const verb = doing.action ?? (err instanceof AgentBrowserTimeoutError || err instanceof BrowserStuckError ? err.verb : undefined);
  const act = waited === true && verb !== undefined ? ACTS[verb] : undefined;
  if (act !== undefined) return tell(`${act} on the page at ${at} did not finish: ${why}.`, holding, crowded, next);
  const reading = (err instanceof AgentBrowserTimeoutError || err instanceof BrowserStuckError) && verb !== 'open';
  if (reading) return tell(`The page at ${at} stopped answering while it was read: ${why}.`, holding, crowded, next);
  if (phase === 'run' && verb !== 'open') return tell(`The browser stopped while it worked on ${at}${after}: ${why}.`, holding, crowded, next);
  return tell(`${at} ${waited === true ? 'did not finish opening' : 'did not open'}${after}: ${why}.`, holding, crowded, next);
}
