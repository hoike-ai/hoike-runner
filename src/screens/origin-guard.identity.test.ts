import { describe, expect, it } from 'vitest';
import { FixtureDriver } from '../core/driver.js';
import type { BrowserDriver, FixtureSpec } from '../core/driver.js';
import type { EngineEvent } from '../core/types.js';
import { BotCheckError, onIdentityPage, withOriginGuard } from './origin-guard.js';
import type { BotCheckResult } from './bot-check.js';

// The identity provider's hosted pages are reachable only as the caller allows them (the live-run factory adds them to the allowed origins only
// with the in-page guard verified), and a bot check on one is never touched: it is read, reported, and the step stops. Any other origin is still refused.

const APP = 'https://staging.example.test';
const PORTAL = 'https://accounts.example.test';
const IDP = 'https://idp.example.test';
const spec: FixtureSpec = {
  start: 'home',
  states: [
    { sig: 'home', url: `${APP}/`, elements: [{ ref: '@e1', role: 'link', name: 'Sign in', href: `${PORTAL}/sign-in` }, { ref: '@e2', role: 'link', name: 'Elsewhere', href: 'https://evil.example/' }] },
    { sig: 'portal', url: `${PORTAL}/sign-in`, elements: [{ ref: '@e1', role: 'textbox', name: 'Email address' }, { ref: '@e2', role: 'button', name: 'Continue' }] },
  ],
  transitions: [],
};

function harness(opts: { found: boolean; identity?: boolean } = { found: false }) {
  const opened: string[] = [];
  const dispatched: EngineEvent[] = [];
  const checks: number[] = [];
  const inner = new FixtureDriver(spec);
  let at = 'home';
  const driver: BrowserDriver = {
    open: async (u) => { opened.push(u); at = u.startsWith(PORTAL) ? 'portal' : 'home'; await inner.open(u); },
    applyAuth: (s) => inner.applyAuth(s),
    snapshot: () => inner.snapshot(),
    dispatch: async (e) => { dispatched.push(e); },
    close: () => inner.close(),
    screenshot: () => inner.screenshot(),
    hrefOf: (r) => inner.hrefOf(r),
    raw: (argv) => inner.raw(argv),
    evalScript: (js) => inner.evalScript(js),
    detectBotCheck: async (): Promise<BotCheckResult> => { checks.push(1); return opts.found ? { found: true, signal: 'element iframe[src*="challenges.cloudflare.com"]' } : { found: false }; },
  };
  void at;
  const identity = opts.identity === false ? [] : [PORTAL, IDP];
  const guarded = withOriginGuard(driver, [APP, ...identity], APP, undefined, { identityOrigins: identity });
  return { guarded, opened, dispatched, checks, inner };
}

describe('the origin guard and the identity provider\'s pages', () => {
  it('lets a browser open and navigate to an identity origin the caller allowed, and still refuses every other origin', async () => {
    const { guarded, opened } = harness();
    await guarded.open(`${PORTAL}/sign-in`);
    await guarded.dispatch({ kind: 'navigate', payload: `${APP}/` });
    await guarded.dispatch({ kind: 'navigate', payload: `${IDP}/v1/client` });
    expect(opened).toEqual([`${PORTAL}/sign-in`]);
    for (const bad of ['https://evil.example/', 'https://accounts.example.test.evil.example/', 'http://accounts.example.test/sign-in', `${PORTAL}:8443/x`]) {
      await expect(guarded.open(bad), bad).rejects.toThrow(/outside this environment/);
    }
  });

  it('a browser given no identity origins (the guard was not verified, or the caller did not ask) cannot go there', async () => {
    const { guarded, opened } = harness({ found: false, identity: false });
    await expect(guarded.open(`${PORTAL}/sign-in`)).rejects.toThrow(/outside this environment/);
    expect(opened).toEqual([]);
  });

  it('follows a link to the sign-in page, and refuses the one that leaves for another site', async () => {
    const { guarded, dispatched } = harness();
    await guarded.snapshot();
    await guarded.dispatch({ kind: 'click', target: { ref: '@e1' } });
    expect(dispatched).toEqual([{ kind: 'click', target: { ref: '@e1' } }]);
    await expect(guarded.dispatch({ kind: 'click', target: { ref: '@e2' } })).rejects.toThrow(/leads outside this environment/);
  });

  it('typing into the page\'s own fields is allowed when there is no bot check, and the check is looked for before each action there', async () => {
    const { guarded, dispatched, checks } = harness({ found: false });
    await guarded.open(`${PORTAL}/sign-in`);
    await guarded.snapshot();
    await guarded.dispatch({ kind: 'fill', target: { ref: '@e1' }, payload: 'leader@example.test' });
    await guarded.dispatch({ kind: 'click', target: { ref: '@e2' } });
    expect(dispatched.map((e) => e.kind)).toEqual(['fill', 'click']);
    expect(checks).toHaveLength(2);
  });

  it('a page that shows a bot check is never interacted with: the step says bot_check and nothing reaches the browser', async () => {
    const { guarded, dispatched } = harness({ found: true });
    await guarded.open(`${PORTAL}/sign-in`);
    await guarded.snapshot();
    for (const event of [{ kind: 'click', target: { ref: '@e2' } }, { kind: 'fill', target: { ref: '@e1' }, payload: 'x' }, { kind: 'press', payload: 'Enter' }] as EngineEvent[]) {
      const err = await guarded.dispatch(event).catch((e: unknown) => e);
      expect(err, event.kind).toBeInstanceOf(BotCheckError);
      expect((err as Error).message).toMatch(/^bot_check: the page shows a bot check \(element iframe/);
      expect((err as Error).message).toContain('never interacts with one');
    }
    expect(dispatched).toEqual([]);
    // Reading and moving on are not touching it.
    await guarded.dispatch({ kind: 'scroll' });
    await guarded.dispatch({ kind: 'navigate', payload: `${APP}/` });
    expect(dispatched.map((e) => e.kind)).toEqual(['scroll', 'navigate']);
  });

  it('a raw command or a script step is refused too while the page shows a bot check: the typed steps are not the only way to touch it', async () => {
    const { guarded, inner } = harness({ found: true });
    await guarded.open(`${PORTAL}/sign-in`);
    await guarded.snapshot();
    for (const argv of [['click', '@e2'], ['fill', '@e1', 'x'], ['press', 'Enter'], ['find', 'role', 'button', 'click']]) {
      await expect(guarded.raw!(argv), argv.join(' ')).rejects.toBeInstanceOf(BotCheckError);
    }
    await expect(guarded.evalScript!("document.querySelector('iframe').click()")).rejects.toBeInstanceOf(BotCheckError);
    expect(inner.rawCalls).toEqual([]);
    expect(inner.scriptCalls).toEqual([]);
    // Reading is not touching it.
    await guarded.raw!(['get', 'title']);
    await guarded.raw!(['snapshot']);
    expect(inner.rawCalls).toEqual([['get', 'title'], ['snapshot']]);
  });

  it('with no bot check on the page, raw and script run on an identity page as they do anywhere (the in-page guard holds the writes)', async () => {
    const { guarded, inner } = harness({ found: false });
    await guarded.open(`${PORTAL}/sign-in`);
    await guarded.snapshot();
    await guarded.raw!(['fill', '@e1', 'x']);
    await guarded.evalScript!('1 + 1');
    expect(inner.rawCalls).toEqual([['fill', '@e1', 'x']]);
    expect(inner.scriptCalls).toEqual(['1 + 1']);
  });

  it('is only on the lookout on an identity page: the app\'s own pages are acted on with no check at all', async () => {
    const { guarded, dispatched, checks } = harness({ found: true });
    await guarded.open(`${APP}/`);
    await guarded.snapshot();
    await guarded.dispatch({ kind: 'click', target: { ref: '@e1' } });
    expect(dispatched).toHaveLength(1);
    expect(checks).toEqual([]);
  });

  it('a driver that cannot look for a bot check acts as it did: the in-page guard still holds every write', async () => {
    const inner = new FixtureDriver(spec);
    const dispatched: EngineEvent[] = [];
    const bare: BrowserDriver = { open: (u) => inner.open(u), applyAuth: (s) => inner.applyAuth(s), snapshot: () => inner.snapshot(), dispatch: async (e) => { dispatched.push(e); }, close: () => inner.close() };
    const guarded = withOriginGuard(bare, [APP, PORTAL], APP, undefined, { identityOrigins: [PORTAL] });
    await guarded.open(`${PORTAL}/sign-in`);
    await guarded.snapshot();
    await guarded.dispatch({ kind: 'fill', target: { ref: '@e1' }, payload: 'someone@example.com' });
    expect(dispatched).toHaveLength(1);
  });
});

describe('onIdentityPage', () => {
  it('is true for a page of an identity origin, by origin and nothing looser', () => {
    expect(onIdentityPage(`${PORTAL}/sign-in?redirect_url=x`, [PORTAL])).toBe(true);
    expect(onIdentityPage(`${APP}/`, [PORTAL])).toBe(false);
    expect(onIdentityPage('https://accounts.example.test.evil.example/', [PORTAL])).toBe(false);
    expect(onIdentityPage(undefined, [PORTAL])).toBe(false);
    expect(onIdentityPage('not a url', [PORTAL])).toBe(false);
    expect(onIdentityPage(`${PORTAL}/`, [])).toBe(false);
  });
});
