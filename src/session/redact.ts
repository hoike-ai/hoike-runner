import { MIN_SECRET_LENGTH, secretForms, secretsFoundIn } from '../contract/safety.js';
import { takeOutForm } from '../secrets/match.js';
import type { SavedDatabase, SavedState, SavedValue } from '../core/browser-state.js';

/** `value` with every secret's value taken out of its text, in each way a page or a log may write it (`secretForms`). */
export function redactSecrets<T>(value: T, secrets: Readonly<Record<string, string>>): T {
  const forms = [...new Map(Object.values(secrets).filter((s) => s.length >= MIN_SECRET_LENGTH).flatMap((s) => secretForms(s).map((f) => [f, s] as const)))].sort(([a], [b]) => b.length - a.length);
  if (forms.length === 0) return value;
  const clean = (text: string): string => forms.reduce((t, [f, s]) => takeOutForm(t, f, s, '[redacted]'), text);
  const plain = (v: object): boolean => { const p = Object.getPrototypeOf(v) as unknown; return p === Object.prototype || p === null; };
  // Bytes, dates and the like are passed as they are: they hold no text.
  const walk = (v: unknown): unknown => {
    if (typeof v === 'string') return clean(v);
    if (Array.isArray(v)) return v.map(walk);
    if (v !== null && typeof v === 'object' && plain(v)) return Object.fromEntries(Object.entries(v).map(([k, x]) => [clean(k), walk(x)]));
    return v;
  };
  return walk(value) as T;
}

/**
 * A saved browser state (PW1) without any cookie, local storage item or IndexedDB record that holds a secret's value in any of `secretForms`, in its name or its value: an app that
 * keeps the password in a cookie or in storage loses that one entry from the session file, and keeps the rest.
 */
export function withoutSecretEntries(state: SavedState, secrets: Readonly<Record<string, string>>): SavedState {
  const clean = (entry: object): boolean => secretsFoundIn(entry, secrets).length === 0;
  // A database may hold thousands of records: they are looked at one by one only when there is something to find.
  const database = (d: SavedDatabase): SavedDatabase => (clean(d) ? d : { ...d, stores: d.stores.map((s) => ({ ...s, records: s.records.filter(clean) })) });
  return {
    cookies: state.cookies.filter(clean),
    origins: state.origins.map((o) => ({ ...o, localStorage: o.localStorage.filter(clean), indexedDB: o.indexedDB.map(database) })).filter((o) => o.localStorage.length > 0 || o.indexedDB.length > 0),
  };
}

/** Text that reads as a token. A database also holds an app's plain words, which must stay readable in what a job sends. */
const TOKEN = /^[\w.~+/=-]{20,}$/;

/** The values of a state that are the session itself, to be redacted: each cookie's, each local storage item's, and each token in IndexedDB. */
export function sessionValuesIn(state: SavedState): string[] {
  const out = [...state.cookies.map((c) => c.value), ...state.origins.flatMap((o) => o.localStorage.map((i) => i.value))];
  const walk = (v: SavedValue): void => {
    if (typeof v === 'string') { if (TOKEN.test(v)) out.push(v); } else if (Array.isArray(v)) v.forEach(walk);
  };
  for (const o of state.origins) for (const d of o.indexedDB) for (const s of d.stores) for (const r of s.records) walk(r);
  return out;
}
