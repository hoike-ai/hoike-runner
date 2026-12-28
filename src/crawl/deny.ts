// The links a crawl never follows. A link only asks for a page, but apps do sign people out and delete things when one is opened.

/** Whole words, of a link's name or its address, where "logOut", "log-out", "log_out" and "log out" are the same two words. */
export const DENIED_WORDS: readonly RegExp[] = [/\b(log|sign) ?(out|off)\b/, /\b(delete|destroy|remove)\b/, /\b(unsubscribe|opt ?out)\b/];

const spelledOut = (text: string): string => text.replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

/** An address without its host: a site called remove.example has pages like any other. */
function afterHost(address: string): string {
  const path = address.replace(/^[a-z][a-z0-9+.-]*:\/\/[^/?#]*/i, '');
  try {
    return decodeURIComponent(path);
  } catch {
    return path;
  }
}

/** Whether a crawl stays away from a link. The one place that says so: an environment's own patterns would be added to `words` here. */
export function isDenied(link: { name?: string | undefined; address?: string | undefined }, words: readonly RegExp[] = DENIED_WORDS): boolean {
  const said = [spelledOut(link.name ?? ''), spelledOut(afterHost(link.address ?? ''))];
  return words.some((w) => said.some((text) => w.test(text)));
}
