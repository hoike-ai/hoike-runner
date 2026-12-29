import { redactText } from '../replay/scrub.js';
import { redactSecrets } from '../session/redact.js';

// An error nothing expected, in words for the log: its name, code, path and message, so that a full disk or a permissions problem says what it is. Never a secret: values given
// as secrets and Hoʻike's keys are taken out, and a message that may quote a file or a command line is left out altogether.

export const HOIKE_KEY = /hoike_[a-z]+_[A-Za-z0-9_-]+/g;

/** `secrets`: values by name that must not be printed. */
export function describeError(err: unknown, secrets: Readonly<Record<string, string>> = {}): string {
  // Something thrown that isn't an Error could be anything, a secret included.
  if (!(err instanceof Error)) return 'error';
  const e = err as Error & { code?: unknown; status?: unknown; path?: unknown; cmd?: unknown };
  const clean = (text: string): string => redactSecrets(text, secrets).replace(HOIKE_KEY, '[redacted]').replace(/\p{C}+/gu, ' ');
  const facts: string[] = [];
  if ((typeof e.code === 'string' && /^\w{1,60}$/.test(e.code)) || typeof e.code === 'number') facts.push(`code ${String(e.code)}`);
  else if (typeof e.status === 'number') facts.push(`status ${String(e.status)}`);
  if (typeof e.path === 'string') facts.push(`path ${clean(e.path)}`);
  const head = facts.length > 0 ? `${e.name} (${facts.join(', ')})` : e.name;
  // A JSON parser quotes what it read, and a failed program's message is its command line.
  const quotes = e.name === 'SyntaxError' || e.cmd !== undefined || e.message.startsWith('Command failed');
  return quotes || e.message === '' ? head : `${head}: ${redactText(clean(e.message), 300)}`;
}
