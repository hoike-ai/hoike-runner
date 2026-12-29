// The words for an address the browser was sent to that its environment doesn't have, such as a sign-in page on another host. They name the host and
// the way out. An address's query can hold a secret, so no reason ever has one.

/** An address on the computer itself or its network, which is http unless it says otherwise. Any other is https. */
function isNearby(hostname: string): boolean {
  return /(^|\.)localhost$/.test(hostname) || /\.local$/.test(hostname) || /^(127|10)(\.\d{1,3}){3}$/.test(hostname) || /^192\.168(\.\d{1,3}){2}$/.test(hostname)
    || /^172\.(1[6-9]|2\d|3[01])(\.\d{1,3}){2}$/.test(hostname) || hostname === '[::1]' || !/[.:]/.test(hostname);
}

function webAddress(url: string): URL | undefined {
  try {
    const u = new URL(url);
    return (u.protocol === 'http:' || u.protocol === 'https:') && u.host !== '' ? u : undefined;
  } catch {
    return undefined;
  }
}

const usualScheme = (hostname: string): string => (isNearby(hostname) ? 'http:' : 'https:');

/** Why the browser went no further. The host has its scheme only when that isn't the one `originSaid` would give it. */
export function sentElsewhere(url: string): string {
  const u = webAddress(url);
  if (u === undefined) return 'It was sent to an address that isn’t part of this environment.';
  const host = u.protocol === usualScheme(u.hostname) ? u.host : u.origin;
  return `It was sent to ${host}, which isn’t part of this environment. Add it under Sign-in and other addresses to let Hoʻike follow it.`;
}

const SENT = /\bIt was sent to ((?:https?:\/\/)?[^\s,/]+), which isn’t part of this environment/;

/** The origin that a text with `sentElsewhere`'s words names. */
export function originSaid(text: string): string | undefined {
  const said = SENT.exec(text)?.[1];
  if (said === undefined) return undefined;
  if (/^https?:/.test(said)) return webAddress(said)?.origin;
  const u = webAddress(`http://${said}`);
  return u === undefined ? undefined : webAddress(`${usualScheme(u.hostname)}//${said}`)?.origin;
}

/** The host that a text with `sentElsewhere`'s words names. */
export function hostSaid(text: string): string | undefined {
  const origin = originSaid(text);
  return origin === undefined ? undefined : new URL(origin).host;
}

/** An address as a reason may show it: no query, no fragment, no password. A path stays a path. */
export const withoutQuery = (url: string): string => url.replace(/[?#].*$/s, '').replace(/^([a-z0-9+.-]+:)?\/\/[^/]*@/i, '$1//');

/** Of any scheme: a web socket's address can hold a ticket. Each run of letters is looked at once, from its start. */
const ADDRESS = /(?<![a-z0-9+.-])[a-z0-9+.-]+:\/\/(?:\[[^\]\s]*\])?[^\s"'<>)\]]*/gi;
/** What the origin guard says, whole or cut off within a long address. */
const REFUSED = /^(?:opening|navigating to) "(https?:\/\/[^"]*)(?:" is outside this environment.*|…)$/s;

/** A reason that was stored before `sentElsewhere`, or that a runner put a whole address in, as it is said now. In any other text each address loses its query. */
export function plainAddresses(reason: string): string {
  const refused = REFUSED.exec(reason)?.[1];
  if (refused !== undefined) return sentElsewhere(refused);
  return reason.replace(ADDRESS, (address) => {
    // A `…` right after `=` stands for a value that was hidden: it goes with the query.
    const tail = /(?<!=)[.,;:!?…]+$/.exec(address)?.[0] ?? '';
    return withoutQuery(address.slice(0, address.length - tail.length)) + tail;
  });
}
