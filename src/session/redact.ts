import { MIN_SECRET_LENGTH, secretForms } from '../contract/safety.js';

/** `value` with every secret's value taken out of its text, in each way a page or a log may write it (`secretForms`). */
export function redactSecrets<T>(value: T, secrets: Readonly<Record<string, string>>): T {
  const forms = [...new Set(Object.values(secrets).filter((s) => s.length >= MIN_SECRET_LENGTH).flatMap(secretForms))].sort((a, b) => b.length - a.length);
  if (forms.length === 0) return value;
  const clean = (text: string): string => forms.reduce((t, f) => (t.includes(f) ? t.split(f).join('[redacted]') : t), text);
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
