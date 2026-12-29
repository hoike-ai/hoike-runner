import { describe, expect, it } from 'vitest';
import { RunnerSaid } from '../core/runner-said.js';
import { AgentBrowserError, AgentBrowserTimeoutError, NativeDialogUnhandledError } from '../medium/browser/cli.js';
import { GuardRefusedError } from '../screens/origin-guard.js';
import { engine, spyDriver, stepCtx } from './test-kit.js';
import { pageLost, plainError } from './plain-error.js';

const LEAK = 'Aloha Leilani wss://live.books.test/s?ticket=tk_9981';
const exited = (error: string): Error => new Error(`agent-browser exited with exit code 1: ${JSON.stringify({ success: false, data: null, error })}`);

describe('what a reason says of an error', () => {
  it.each<[string, unknown, string]>([
    ['an error of the browser', new AgentBrowserError(LEAK), 'an error the runner did not expect (AgentBrowserError)'],
    ['one with no type of its own', new Error(LEAK), 'an error the runner did not expect'],
    ['something thrown that is no error', LEAK, 'an error the runner did not expect'],
    ['a wait that ran out', new AgentBrowserTimeoutError('click', 30_000), 'the browser gave no answer within 30 seconds'],
    ['agent-browser giving up first', exited(`Operation timed out. ${LEAK}`), 'the browser gave no answer in time'],
    ['an address that did not open', exited(`Navigation failed: net::ERR_CONNECTION_REFUSED at ${LEAK}`), 'nothing is listening there (net::ERR_CONNECTION_REFUSED)'],
    ['a target that matches nothing', new AgentBrowserError(`Element not found: ${LEAK}`), 'the browser did not find the element on the page'],
    ['one that something covers', new AgentBrowserError(`Element '@e1' is covered by <div class="${LEAK}"> at its click point, so the input`), 'something on the page covers the element, so a click would land on that instead'],
    ['one that is disabled', new AgentBrowserError(`Element '@e1' is disabled, so the click would not reach it ${LEAK}`), 'the element is disabled'],
    ['one of a page that is gone', new AgentBrowserError(`Ref @e1 is from a document that is no longer loaded (${LEAK})`), 'the page or tab it was on is gone'],
    ['a tab that closed itself', exited(`CDP error (Runtime.evaluate): Target closed: CDP session ${LEAK} detached`), 'the page or tab it was on is gone'],
    ['an option that is not there', exited(`option_not_found: No option matched ["${LEAK}"]`), 'the list has no such option'],
    ['the same, from its exit', exited(`Element not found. ${LEAK}`), 'the browser did not find the element on the page'],
    ['those words further on, which can be the page’s', new AgentBrowserError(`${LEAK} Element not found`), 'an error the runner did not expect (AgentBrowserError)'],
    ['a page script that failed', exited(`Evaluation error: ReferenceError: ${LEAK}`), 'the script stopped with a ReferenceError'],
    ['the runner’s own words', new RunnerSaid('the secret pw was not typed: see https://books.test/a?ticket=1'), 'the secret pw was not typed: see https://books.test/a'],
  ])('%s', (_name, err, said) => { expect(plainError(err)).toBe(said); });

  it('says that the page could not be read, except where the runner’s own words say more', () => {
    expect(pageLost(new Error(LEAK))).toBe('the page could not be read: an error the runner did not expect');
    expect(pageLost(new GuardRefusedError('the page was refused'))).toBe('the page was refused');
    expect(pageLost(new NativeDialogUnhandledError('snapshot', 13_000))).toMatch(/^native_dialog_unhandled: /);
  });

  it('only a live session is told an action’s error in the browser’s words', async () => {
    const reasonOf = async (over: object): Promise<string | undefined> => {
      const { driver } = spyDriver({ start: 'a', transitions: [], states: [{ sig: 'a', url: 'http://fixture/a', elements: [{ ref: '@e1', role: 'button', name: 'Go' }] }] });
      driver.dispatch = async () => { throw new AgentBrowserError(LEAK); };
      return (await engine().execute({ event: { kind: 'click' }, targetName: 'Go' }, stepCtx(driver, over))).reason;
    };
    expect(await reasonOf({})).toBe('step could not be performed: an error the runner did not expect (AgentBrowserError)');
    expect(await reasonOf({ browserWords: true })).toBe(`step could not be performed: agent-browser error: ${LEAK}`);
  });
});
