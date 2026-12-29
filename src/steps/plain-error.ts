import { RunnerSaid } from '../core/runner-said.js';
import { AgentBrowserNotStartedError, AgentBrowserRefusedError, AgentBrowserTimeoutError, BrowserClosedError, BrowserStuckError, browserWords } from '../medium/browser/cli.js';
import { UnsupportedEventError } from '../medium/browser/event-vocabulary.js';
import { PageUnsettledError } from '../medium/browser/settle.js';
import { plainAddresses } from '../net/refused-address.js';
import { isGuardRefusal } from '../screens/origin-guard.js';

// What a reason says of an error. The words of an error the browser gave can quote the page, an address with a ticket in it or what a step typed, so they are never repeated.

const NET: ReadonlyArray<[RegExp, string]> = [
  [/CONNECTION_REFUSED/, 'nothing is listening there'], [/NAME_NOT_RESOLVED|NAME_RESOLUTION/, 'its name has no address on this network'],
  [/TUNNEL_CONNECTION_FAILED/, 'the runner’s proxy could not connect to it'], [/PROXY/, 'Chrome could not reach the runner’s own proxy'],
  [/CERT|SSL/, 'its security certificate was not accepted'], [/TIMED_OUT/, 'it did not answer in time'], [/CONNECTION_(RESET|CLOSED)|EMPTY_RESPONSE/, 'it closed the connection without an answer'],
  [/TOO_MANY_REDIRECTS/, 'it kept sending the browser to another address'], [/ABORTED/, 'the page was left, or became a download, before it opened'],
];

/** Chrome's own code for an address that did not open, in words, or undefined when the error has none. */
export function netWords(err: unknown): string | undefined {
  const net = err instanceof Error ? /net::ERR_[A-Z_]+/.exec(err.message)?.[0] : undefined;
  return net === undefined ? undefined : `${NET.find(([re]) => re.test(net))?.[1] ?? 'the connection failed'} (${net})`;
}

export const seconds = (ms: number): string => { const s = Math.max(1, Math.round(ms / 1000)); return `${String(s)} second${s === 1 ? '' : 's'}`; };

/** An error nobody expected: at most its type. Its words could quote a page, an address or what a step typed. */
export const unexpected = (err: unknown): string => `an error the runner did not expect${err instanceof Error && err.name !== 'Error' && /^\w{1,60}$/.test(err.name) ? ` (${err.name})` : ''}`;

/** agent-browser gives up on a page by itself after 25 seconds, before the runner's 30, with these words and no error of its own type (0.27.0). */
const GAVE_UP = /Operation timed out/i;

/** Whether the browser waited for an answer until its time was up, and not that something answered with an error. */
export const ranOutOfTime = (err: unknown): boolean =>
  err instanceof AgentBrowserTimeoutError || err instanceof BrowserStuckError || (err instanceof Error && GAVE_UP.test(err.message));

/** agent-browser's answer when a target matches nothing. Only at the start of what it said: further on, the words can be the page's. */
const NOT_FOUND = /^(?:Element not found|Unknown ref|no element)\b/i;
/** What agent-browser (0.45.1) says of an element it found and could not use, each from the start of its words: the rest can quote the page. */
const UNUSABLE: ReadonlyArray<[RegExp, string]> = [
  [/^Element '[^']{0,200}' is covered by </, 'something on the page covers the element, so a click would land on that instead'],
  [/^Element (?:'[^']{0,200}'|\S{1,200}|<select>) is disabled\b/, 'the element is disabled'],
  [/^Element '[^']{0,200}' is [^:]{1,60}, so the click would not reach it/, 'the element is not where a click can reach it'],
  [/^(?:Ref \S{1,40} is from a document that is no longer loaded|(?:CDP error \([\w.]{1,60}\): )?Target closed\b)/, 'the page or tab it was on is gone'],
  [/^option_not_found\b/, 'the list has no such option'],
];
/** The type of the error a page script stopped with. */
const SCRIPT = /^Evaluation error: (?:Uncaught )?((?:Eval|Range|Reference|Syntax|Type|URI)Error)\b/;

/** What an error is, for the reason of a step, a run or a picture: the runner's own words as they are, and of any other error what it means, or its type. */
export function plainError(err: unknown): string {
  // Their words are the runner's. A closed browser's start with the code that says why.
  if (isGuardRefusal(err)) return (err as Error).message;
  if (err instanceof RunnerSaid || err instanceof BrowserClosedError || err instanceof AgentBrowserRefusedError || err instanceof UnsupportedEventError) return plainAddresses(err.message);
  if (err instanceof AgentBrowserTimeoutError) return `the browser gave no answer within ${seconds(err.timeoutMs)}`;
  if (ranOutOfTime(err)) return 'the browser gave no answer in time';
  if (err instanceof AgentBrowserNotStartedError) return `agent-browser, the program that drives Chrome, could not be run (${err.code})`;
  if (err instanceof PageUnsettledError) return 'the page kept changing';
  const words = err instanceof Error ? browserWords(err.message) : '';
  if (NOT_FOUND.test(words)) return 'the browser did not find the element on the page';
  const unusable = UNUSABLE.find(([re]) => re.test(words))?.[1];
  if (unusable !== undefined) return unusable;
  const script = SCRIPT.exec(words)?.[1];
  if (script !== undefined) return `the script stopped with a ${script}`;
  return netWords(err) ?? unexpected(err);
}

/** What agent-browser says when a page script threw. Only a script's own error starts so. */
const THREW = /^Evaluation error: (?:Uncaught (?!\(in promise\)$))?(?:\(in promise\) )?/;

/**
 * Why a script step's own script stopped, in the script's words: they are its author's, unlike those of an error the browser gave. Without its stack, and without the query of
 * an address. Undefined when the error is not the script's.
 */
export function scriptError(err: unknown): string | undefined {
  if (!(err instanceof Error)) return undefined;
  const words = browserWords(err.message);
  if (!THREW.test(words)) return undefined;
  const said = words.replace(THREW, '').replace(/\n\s+at [^]*$/, '').trim();
  return said === '' || said === 'Uncaught' || said === 'Uncaught (in promise)' || said === 'Object'
    ? 'the script threw something that is not an Error, so there is no message to show: use throw new Error("…")'
    : `the script stopped with ${plainAddresses(said)}`;
}

/** Why a step had no page to work on. */
export const pageLost = (err: unknown): string => (isGuardRefusal(err) || err instanceof BrowserClosedError ? plainError(err) : `the page could not be read: ${plainError(err)}`);
