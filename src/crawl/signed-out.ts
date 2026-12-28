import type { A11ySnapshot } from '../core/driver.js';

// Whether a page is one that asks who you are. A driver has no marker of a role being signed in, so a crawl goes by what the page is, and then asks its start page.

/** The address of a sign-in page: `/login`, `/users/sign_in`, `/#/signin`, `/login.php`. */
export const isSignInAddress = (url: string): boolean => /\/(log|sign)[-_]?in(\.\w+)?(?=[/?#]|$)/i.test(url.replace(/^[a-z][a-z0-9+.-]*:\/\/[^/]*/i, '').replace(/\?[^#]*/, ''));

/** Its address is a sign-in page's, or it has a password field and a button to sign in. */
export function asksToSignIn(page: Pick<A11ySnapshot, 'url' | 'elements'>): boolean {
  const has = (role: string, name: RegExp): boolean => page.elements.some((e) => e.role === role && name.test(e.name ?? ''));
  return isSignInAddress(page.url) || (has('textbox', /pass(word|code|phrase)/i) && has('button', /\b(log|sign)[ -]?in\b/i));
}
