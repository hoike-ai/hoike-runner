import { describe, it, expect, afterAll } from 'vitest';
import { crawl, type CrawledPage } from './crawler.js';
import { createAgentBrowserDriver } from '../medium/browser/agent-browser-driver.js';
import { withSemanticSig } from '../medium/browser/semantic-sig.js';
import { withSettleOnNavigate } from '../medium/browser/settle.js';
import { AgentBrowserCli } from '../medium/browser/cli.js';

/**
 * Live anonymous crawl of the public surface of the local example stack.
 * Gated on ENGINE_LIVE_CRAWL=1 so the full test suite stays offline-safe.
 * Reads ONLY: the crawler follows links without typing, filling, or submitting,
 * so it cannot mutate app state by construction.
 */
describe.skipIf(!process.env['ENGINE_LIVE_CRAWL'])('live anonymous crawl', () => {
  const sessionName = `qa-anon-crawl-${Date.now()}`;
  const raw = createAgentBrowserDriver(sessionName);
  const driver = withSemanticSig(withSettleOnNavigate(raw));

  afterAll(async () => {
    try {
      await new AgentBrowserCli({ session: sessionName }).run(['close']);
    } catch {
      // best-effort cleanup; do not fail the suite if close errors
    }
  });

  it(
    'finds at least one page, each address once, and stays on its origin',
    async () => {
      const pages: CrawledPage[] = [];
      const { skipped } = await crawl(driver, { startUrls: ['http://localhost:5040/'], maxPages: 5, maxDepth: 2, onDone: (p) => { pages.push(p); } });
      const addresses = pages.map((p) => p.snapshot.url);
      console.info('[crawl] pages:', addresses, 'skipped:', skipped);
      expect(pages.length).toBeGreaterThanOrEqual(1);
      expect(new Set(addresses).size).toBe(pages.length);
      expect(new Set(addresses.map((a) => new URL(a).origin))).toEqual(new Set(['http://localhost:5040']));
    },
    180_000,
  );
});
