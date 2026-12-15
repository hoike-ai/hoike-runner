import type { BrowserCookie } from '../../core/auth.js';

/** Translate a cookie into `agent-browser cookies set ...` argv. Optional
 *  attributes are appended only when present (booleans become bare flags). */
export function cookieSetArgs(c: BrowserCookie): string[] {
  const args = ['cookies', 'set', c.name, c.value];
  if (c.url !== undefined) args.push('--url', c.url);
  if (c.domain !== undefined) args.push('--domain', c.domain);
  if (c.path !== undefined) args.push('--path', c.path);
  if (c.httpOnly) args.push('--httpOnly');
  if (c.secure) args.push('--secure');
  if (c.sameSite !== undefined) args.push('--sameSite', c.sameSite);
  if (c.expires !== undefined) args.push('--expires', String(c.expires));
  return args;
}

/** Translate origin-scoped headers into `agent-browser set headers <json>` argv. */
export function headersArgs(headers: Record<string, string>): string[] {
  return ['set', 'headers', JSON.stringify(headers)];
}
