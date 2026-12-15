import { describe, it, expect } from 'vitest';
import {
  networkToEmitted, checkNoServerError, checkNoPageError, type NetworkRequest,
} from './observation.js';

describe('observation transforms', () => {
  it('maps network requests to emitted cascade events with path-only names', () => {
    const reqs: NetworkRequest[] = [{ method: 'POST', url: 'https://x.test/api/ping?q=1', status: 200 }];
    expect(networkToEmitted(reqs)).toEqual([{ name: 'http:POST /api/ping', props: { status: 200 } }]);
  });
  it('omits status in props when the request has no status', () => {
    const out = networkToEmitted([{ method: 'GET', url: 'https://x.test/a' }]);
    expect(out).toEqual([{ name: 'http:GET /a', props: {} }]);
  });
  it('flags a 5xx as a server-error invariant diff', () => {
    expect(checkNoServerError([{ method: 'GET', url: '/a', status: 503 }])?.kind).toBe('invariant-failed');
    expect(checkNoServerError([{ method: 'GET', url: '/a', status: 200 }])).toBeNull();
  });
  it('flags page errors', () => {
    expect(checkNoPageError(['TypeError'])?.kind).toBe('invariant-failed');
    expect(checkNoPageError([])).toBeNull();
  });
});
