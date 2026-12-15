import type { EmittedEvent, Diff } from '../../core/types.js';

export interface NetworkRequest {
  method: string;
  url: string;
  status?: number;
  resourceType?: string;
}

function pathOf(url: string): string {
  try {
    return new URL(url).pathname;
  } catch {
    return url;
  }
}

export function networkToEmitted(requests: NetworkRequest[]): EmittedEvent[] {
  return requests.map((r) => ({
    name: `http:${r.method} ${pathOf(r.url)}`,
    props: r.status === undefined ? {} : { status: r.status },
  }));
}

export function checkNoServerError(requests: NetworkRequest[]): Diff | null {
  const bad = requests.find((r) => typeof r.status === 'number' && r.status >= 500);
  if (!bad) return null;
  return {
    kind: 'invariant-failed',
    expected: 'no 5xx responses',
    actual: { url: bad.url, status: bad.status },
    message: `server-error invariant: ${bad.method} ${bad.url} returned ${bad.status}`,
  };
}

export function checkNoPageError(errors: unknown[]): Diff | null {
  if (errors.length === 0) return null;
  return {
    kind: 'invariant-failed',
    expected: 'no page errors',
    actual: errors,
    message: `page-error invariant: ${errors.length} uncaught error(s)`,
  };
}
