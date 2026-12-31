import { parseCall } from './calls.js';

// How a sign-in that failed names the app's calls that were stopped, and how Settings reads them back. The calls themselves are in `calls.ts`.

/** How much of a reason the calls may take: a sign-in check keeps the start of one. */
const MAX_NAMED = 240;

/**
 * Of calls stopped on sites that the environment lists besides its apps' own: whose they may be, and where such a site belongs. Nothing for no site. It is said before the calls, as what keeps a
 * reason keeps its start. No comma or full stop touches a site: redaction would read it as part of the address.
 */
export function providerSiteWords(sites: readonly string[]): string {
  const named = [...new Set(sites)].slice(0, 3);
  if (named.length === 0) return '';
  const one = named.length === 1;
  return `If ${named.join(' and ')} ${one ? 'is' : 'are'} the sign-in provider’s, move ${one ? 'it' : 'them'} from the environment’s addresses to the recipe’s origins. `;
}

/** What a failed sign-in says of calls to such sites, or nothing. `calls`: each as `POST /path`, with its site. */
export function providerCallsWords(calls: ReadonlyMap<string, string>): string {
  if (calls.size === 0) return '';
  const named: string[] = [];
  for (const c of calls.keys()) if (named.length < 3 && [...named, c].join('').length <= MAX_NAMED) named.push(c);
  const one = new Set(calls.values()).size === 1;
  return ` ${providerSiteWords([...calls.values()])}Among the environment’s addresses ${one ? 'it is' : 'they are'} held to reading, as the app is, so Hoʻike stopped ${named.length > 0 ? named.map((c) => `\`${c}\``).join(', ') : 'calls'} while signing in.`;
}

/** What a failed sign-in says of the app's calls that were stopped, or nothing. `blockedCallsIn` reads the calls back out of it, for Settings to offer. */
export function blockedCallsWords(calls: readonly string[]): string {
  const named: string[] = [];
  for (const c of new Set(calls)) {
    if (!parseCall('sign_in', c).ok || named.length === 3 || [...named, c].join('').length > MAX_NAMED) continue;
    named.push(c);
  }
  if (named.length === 0) return '';
  const one = named.length === 1;
  return ` The app tried to send ${named.map((c) => `\`${c}\``).join(', ')} while signing in, and Hoʻike stopped ${one ? 'it' : 'them'}. If ${one ? 'it is' : 'they are'} part of signing in, add ${one ? 'it' : 'them'} to the role’s sign-in calls for this environment. On Production only an Admin does, in Library › Roles.`;
}

export function blockedCallsIn(reason: string | undefined): string[] {
  const m = /The app tried to send ((?:`[^`]+`(?:, )?)+) while signing in/.exec(reason ?? '');
  return m === null ? [] : [...m[1]!.matchAll(/`([^`]+)`/g)].map((x) => x[1]!).filter((c) => parseCall('sign_in', c).ok);
}
