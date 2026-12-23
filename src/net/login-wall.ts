/**
 * The sign-in pages that hosting services put in front of a protected preview: an address on one of them is the service's, never the app's. Each is matched by the service's own
 * host, so an app's sign-in page is never taken for one.
 */
export function isLoginWall(url: string): boolean {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return false;
  }
  if (u.protocol !== 'https:') return false;
  const host = u.hostname.toLowerCase().replace(/\.$/, '');
  if (host === 'vercel.com') return /^\/(sso-api|login)(\/|$)/.test(u.pathname);
  return host.endsWith('.cloudflareaccess.com');
}

/** Whether the first answer of `url` is such a page, or sends the browser to one. A 401 of the app's own, from any other server, is the app's. */
export function answersWithLoginWall(url: string, answer: { status: number; location?: string | undefined; server?: string | undefined }): boolean {
  if (answer.status === 401) return answer.server?.toLowerCase() === 'vercel';
  if (answer.status < 300 || answer.status > 399 || answer.location === undefined) return false;
  try {
    return isLoginWall(new URL(answer.location, url).href);
  } catch {
    return false;
  }
}
