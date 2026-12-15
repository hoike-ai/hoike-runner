import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['src/**/*.test.ts'],
    environment: 'node',
    // The SSRF guard resolves hosts before a browser opens: tests get a stand-in DNS (src/net/test-dns.setup.ts).
    setupFiles: ['src/net/test-dns.setup.ts'],
    // A safety net for the opt-in real-Chrome tests (HOIKE_AB_BIN): a killed test run never reaches its `afterAll`, so an agent-browser daemon that has had no command for this long exits by itself.
    env: { AGENT_BROWSER_IDLE_TIMEOUT_MS: '300000' },
  },
});
