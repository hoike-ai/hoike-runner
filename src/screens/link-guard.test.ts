import { describe, it, expect } from 'vitest';
import { linkLeavesEnvironment } from './link-guard.js';
import { AgentBrowserDriver } from '../medium/browser/agent-browser-driver.js';
import type { BrowserDriver } from '../core/driver.js';
import { AgentBrowserError } from '../medium/browser/cli.js';
import { withOriginGuard } from './origin-guard.js';
import { engine, spyDriver, stepCtx } from '../steps/test-kit.js';

const ALLOWED = ['https://staging.example.com'];
const agent = (attr: unknown): BrowserDriver =>
  new AgentBrowserDriver({
    cli: { async run<T>(args: string[]): Promise<T> { return (args[1] === 'attr' ? attr : { url: 'https://staging.example.com/' }) as T; } },
  });

describe('linkLeavesEnvironment', () => {
  it('lets a target with no href (e.g. a button) be clicked', async () => {
    expect(await linkLeavesEnvironment(agent(null), '@e1', ALLOWED)).toEqual({ leaves: false });
    expect(await linkLeavesEnvironment(agent({ value: '' }), '@e1', ALLOWED)).toEqual({ leaves: false });
  });

  it('blocks, with a clear reason, an output shape it does not recognise', async () => {
    const r = await linkLeavesEnvironment(agent({ weird: true }), '@e1', ALLOWED);
    expect(r.leaves).toBe(true);
    expect(r.why).toMatch(/could not read where this link goes \(UnrecognisedAttrOutputError\)/);
  });

  it('blocks an off-origin address and allows an on-origin one', async () => {
    expect((await linkLeavesEnvironment(agent('https://ewaloa.ai/'), '@e1', ALLOWED)).leaves).toBe(true);
    expect((await linkLeavesEnvironment(agent('/story'), '@e1', ALLOWED)).leaves).toBe(false);
  });

  it('is unrestricted without an allowlist', async () => {
    expect(await linkLeavesEnvironment(agent({ weird: true }), '@e1', undefined)).toEqual({ leaves: false });
  });
});

const NO_MATCH = 'Element not found. Verify the selector is correct and the element exists in the DOM.';

describe('a target that matches nothing is not blamed on the link', () => {
  const url = 'https://staging.example.com/';
  const driverFailing = (error: Error) => {
    const d = spyDriver({ start: 'a', states: [{ sig: 'a', url, elements: [] }], transitions: [] });
    d.driver.hrefOf = async () => { throw error; };
    d.driver.dispatch = async (e) => { d.dispatched.push(e); };
    return d;
  };
  const step = { event: { kind: 'click' as const }, selector: { by: 'css' as const, value: '#gone' } };
  const run = async (error: Error, guarded: boolean) => {
    const d = driverFailing(error);
    const driver = guarded ? withOriginGuard(d.driver, ALLOWED, url) : d.driver;
    const outcome = await engine().execute(step, stepCtx(driver, { allowedOrigins: ALLOWED }));
    return { outcome, dispatched: d.dispatched };
  };

  it('says the no-match words, as agent-browser and as a role selector say it, and never clicks', async () => {
    for (const guarded of [false, true]) {
      const r = await run(new AgentBrowserError(NO_MATCH), guarded);
      expect(r.outcome.status).toBe('fail');
      expect(r.outcome.reason).toBe('step could not be performed: the browser did not find the element on the page');
      expect(r.dispatched).toEqual([]);
    }
    const role = new AgentBrowserDriver({ cli: { async run<T>(): Promise<T> { return { snapshot: '', refs: {}, origin: url } as T; } } });
    const link = await linkLeavesEnvironment(role, 'sel:role:button:Gone', ALLOWED);
    expect(link.leaves).toBe(true);
    expect((link.noMatch as Error).message).toBe('no button named "Gone" on the page');
  });

  it('a click the guarded driver is asked for directly says it too', async () => {
    const d = driverFailing(new AgentBrowserError(NO_MATCH));
    const guarded = withOriginGuard(d.driver, ALLOWED, url);
    await expect(guarded.dispatch({ kind: 'click', target: { ref: '#gone' } })).rejects.toThrow(NO_MATCH);
    await expect(guarded.raw!(['click', '#gone'])).rejects.toThrow(NO_MATCH);
    expect(d.dispatched).toEqual([]);
    expect(d.rawCalls).toEqual([]);
  });

  it('a link that cannot be read is still refused in the same words', async () => {
    const r = await run(new AgentBrowserError('CDP error: something else'), false);
    expect(r.outcome.reason).toBe('the link leads outside this environment, so it was not clicked (could not read where this link goes (AgentBrowserError))');
    expect(r.dispatched).toEqual([]);
  });

  it('a link outside is still refused', async () => {
    const d = driverFailing(new Error('unused'));
    d.driver.hrefOf = async () => 'https://ewaloa.ai/';
    const o = await engine().execute(step, stepCtx(d.driver, { allowedOrigins: ALLOWED }));
    expect(o.reason).toBe('the link leads outside this environment, so it was not clicked (it leads to https://ewaloa.ai/)');
    expect(d.dispatched).toEqual([]);
  });
});
