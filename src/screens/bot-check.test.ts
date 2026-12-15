import { runInNewContext } from 'node:vm';
import { describe, expect, it } from 'vitest';
import { BOT_CHECK_SCRIPT, parseBotCheck } from './bot-check.js';

// The bot-check read, run against a small fake page: it finds a challenge a person would have to solve, and ignores an invisible widget.

interface FakeEl { selector: string; width: number; height: number; visibility?: string; display?: string }

function page(els: FakeEl[], text = ''): Record<string, unknown> {
  const style = (el: FakeEl) => ({ visibility: el.visibility ?? 'visible', display: el.display ?? 'block' });
  const byEl = new Map<object, FakeEl>();
  const node = (el: FakeEl) => { const n = { getBoundingClientRect: () => ({ width: el.width, height: el.height }) }; byEl.set(n, el); return n; };
  return {
    document: { querySelectorAll: (sel: string) => els.filter((e) => e.selector === sel).map(node), body: { innerText: text } },
    getComputedStyle: (n: object) => style(byEl.get(n)!),
  };
}
const run = (els: FakeEl[], text = ''): unknown => parseBotCheck((runInNewContext(BOT_CHECK_SCRIPT, page(els, text)) as string));

describe('BOT_CHECK_SCRIPT', () => {
  it('finds a visible challenge frame or container', () => {
    expect(run([{ selector: 'iframe[src*="challenges.cloudflare.com"]', width: 300, height: 65 }])).toEqual({ found: true, signal: 'element iframe[src*="challenges.cloudflare.com"]' });
    expect(run([{ selector: '#clerk-captcha', width: 320, height: 80 }])).toMatchObject({ found: true });
    expect(run([{ selector: '.cf-turnstile', width: 300, height: 65 }])).toMatchObject({ found: true });
  });

  it('ignores an invisible widget: there is nothing for a person to solve, so the page can still be captured', () => {
    expect(run([{ selector: '#clerk-captcha', width: 0, height: 0 }])).toEqual({ found: false });
    expect(run([{ selector: '.cf-turnstile', width: 300, height: 65, display: 'none' }])).toEqual({ found: false });
    expect(run([{ selector: 'iframe[src*="recaptcha"]', width: 300, height: 65, visibility: 'hidden' }])).toEqual({ found: false });
    expect(run([{ selector: 'iframe[src*="recaptcha"]', width: 3, height: 3 }])).toEqual({ found: false });
  });

  it('finds the words of a challenge, and quotes them', () => {
    expect(run([], 'Please verify you are human to continue')).toEqual({ found: true, signal: 'text "verify you are human"' });
    expect(run([], 'Are you a robot?')).toMatchObject({ found: true });
    expect(run([], "I'm not a robot")).toMatchObject({ found: true });
    expect(run([], 'Sign in to Example App. Email address. Continue.')).toEqual({ found: false });
  });

  it('says none was found for a page it cannot read', () => {
    expect(parseBotCheck(runInNewContext(BOT_CHECK_SCRIPT, {}))).toEqual({ found: false });
    for (const bad of [undefined, null, 3, 'nope', '{"found":"yes"}']) expect(parseBotCheck(bad)).toEqual({ found: false });
    expect(parseBotCheck('{"found":true}')).toEqual({ found: true, signal: 'a bot check' });
  });
});
