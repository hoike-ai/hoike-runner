import { scrubValue } from '../medium/browser/scrub-output.js';

// The result of a `script` or `raw` step: JSON, scrubbed of auth secrets and size-capped. The browser driver
// scrubs it too; this is the second wall (the fixture driver and any future driver do not), so nothing a page script reads
// (cookies, storage, tokens) comes out in a response, a draft or a stored step log. One scrubber for both: medium/browser/scrub-output.ts.

export const RESULT_LIMITS = { jsonChars: 16_000, previewChars: 4000 } as const;

/** A script or raw result safe to return and store: secrets redacted, bounded, always JSON-shaped. `undefined` becomes `null`. */
export function scrubResult(value: unknown): unknown {
  const s = scrubValue(value ?? null, RESULT_LIMITS.jsonChars);
  if (!s.truncated) return s.value ?? null;
  return { truncated: true, preview: String(s.value).slice(0, RESULT_LIMITS.previewChars) };
}
