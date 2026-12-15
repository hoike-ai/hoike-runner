import { redactText, scrubUrl, looksSecret } from '../../replay/scrub.js';

// Output scrubbing for the escape hatches: script results, raw commands, storage and network reads.
// Auth secrets never leave the driver: values under secret-looking keys are replaced, free text goes through
// redactText, and the whole thing is size-capped.

export const REDACTED = '[redacted]';

/** Key names whose value is never returned. */
const SECRET_KEY = /(cookie|authorization|^auth$|token|secret|passw(or)?d|pwd|jwt|bearer|credential|^session(_?id)?$|^sid$|signature|api[_-]?key|__clerk|^otp$|csrf|xsrf)/i;

/** A cookie or storage entry's own name (`{ name: '__session', value }`): whatever it looks like a credential, its value is never returned. */
const ENTRY_SECRET_NAME = /(session|token|jwt|auth|sid|clerk|__client|csrf|xsrf|secret|passw)/i;
/** A cookie string `name=value; name=value`: the value of a credential-looking name. */
const COOKIE_PAIR = /(^|;\s*)([\w.%-]*(?:session|token|jwt|auth|sid|clerk|__client|csrf|secret)[\w.%-]*)=([^;]*)/gi;

export interface Scrubbed<T = unknown> {
  value: T;
  /** True when the value was cut to fit the size cap. */
  truncated: boolean;
}

const DEFAULT_MAX_CHARS = 20_000;
const MAX_DEPTH = 8;
const MAX_ITEMS = 200;

function scrubInner(v: unknown, depth: number, key: string | undefined, cap: number): unknown {
  if (key !== undefined && SECRET_KEY.test(key) && v !== null && v !== undefined && typeof v !== 'boolean') return REDACTED;
  if (typeof v === 'string') return looksSecret(v) ? REDACTED : redactText(v.replace(COOKIE_PAIR, (_m, lead: string, name: string) => `${lead}${name}=${REDACTED}`), cap + 1);
  if (v === null || typeof v === 'number' || typeof v === 'boolean' || v === undefined) return v;
  if (depth >= MAX_DEPTH) return '[too deep]';
  if (Array.isArray(v)) {
    const items = v.slice(0, MAX_ITEMS).map((x) => scrubInner(x, depth + 1, undefined, cap));
    return v.length > MAX_ITEMS ? [...items, `[${String(v.length - MAX_ITEMS)} more]`] : items;
  }
  if (typeof v === 'object') {
    const obj = v as Record<string, unknown>;
    // A cookie or storage entry: the name decides whether the value is a secret.
    const label = typeof obj['name'] === 'string' ? obj['name'] : typeof obj['key'] === 'string' ? obj['key'] : undefined;
    const entrySecret = label !== undefined && ENTRY_SECRET_NAME.test(label);
    const out: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(obj).slice(0, MAX_ITEMS)) out[k] = entrySecret && k === 'value' ? REDACTED : scrubInner(x, depth + 1, k, cap);
    return out;
  }
  return String(v);
}

/** A JSON-safe, secret-free copy of `value`, cut to `maxChars` of JSON (a string result is cut as text). */
export function scrubValue(value: unknown, maxChars = DEFAULT_MAX_CHARS): Scrubbed {
  const clean = scrubInner(value, 0, undefined, maxChars);
  const json = JSON.stringify(clean) ?? 'null';
  if (json.length <= maxChars) return { value: clean, truncated: false };
  if (typeof clean === 'string') return { value: `${clean.slice(0, maxChars - 1)}…`, truncated: true };
  return { value: `${json.slice(0, maxChars - 1)}…`, truncated: true };
}

/** A stored value, safe to return: `[redacted]` when its key looks secret or the value looks like a token, else redacted free text. */
export function scrubKeyed(key: string, text: string, maxChars = 500): string {
  return SECRET_KEY.test(key) || looksSecret(text) ? REDACTED : redactText(text, maxChars);
}

/** An error message safe to return: URLs scrubbed, credentials redacted. */
export const scrubMessage = (message: string): string => redactText(message, 1_000);

export { scrubUrl };
