import { vi } from 'vitest';

// Test setup for every test file (vitest.config.ts `setupFiles`). The SSRF guard (src/net/public-address.ts) resolves each environment
// host through DNS before a browser opens, and the tests' fake environments use names that never resolve (`staging.example.test`) or that
// should not depend on the network. Here every name resolves to one public address, so a test exercises everything but DNS itself.
// The guard's own tests pass a resolver of their own; an address written in a URL (127.0.0.1, [::1]) and the `localhost` names are judged
// without DNS, so they are still refused here.
vi.mock('node:dns/promises', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:dns/promises')>();
  // `localtest.me` answers 127.0.0.1 in real DNS: kept here so a name that resolves to loopback is still tested.
  const LOOPBACK_NAMES = new Set(['localtest.me']);
  const lookup = async (host: string, opts?: { all?: boolean }): Promise<unknown> => {
    const address = LOOPBACK_NAMES.has(host.toLowerCase()) ? '127.0.0.1' : '93.184.216.34';
    return opts?.all === true ? [{ address, family: 4 }] : { address, family: 4 };
  };
  return { ...real, default: { ...real, lookup }, lookup };
});
