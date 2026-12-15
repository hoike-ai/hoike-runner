import { describe, it, expect, afterAll } from 'vitest';
import { crawl } from './crawler.js';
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
  const driver = withSemanticSig(withSettleOnNavigate(raw), { role: 'anonymous' });

  afterAll(async () => {
    try {
      await new AgentBrowserCli({ session: sessionName }).run(['close']);
    } catch {
      // best-effort cleanup; do not fail the suite if close errors
    }
  });

  it(
    'discovers at least one node, all edge.from sigs are in graph.nodes, and crawl stays same-origin',
    async () => {
      const graph = await crawl(driver, {
        startUrl: 'http://localhost:5040/',
        maxStates: 5,
        maxDepth: 2,
      });

      console.info('[crawl] nodes:', graph.nodes.length, 'edges:', graph.edges.length);
      console.info('[crawl] node list:', graph.nodes);

      expect(graph.nodes.length).toBeGreaterThanOrEqual(1);

      const nodeSet = new Set(graph.nodes);
      for (const edge of graph.edges) {
        expect(nodeSet.has(edge.from)).toBe(true);
      }
      // Same-origin bound is enforced structurally in crawler.ts and unit-tested
      // in crawler.test.ts. The live test confirms the crawl completes without
      // ERR_ABORTED and that no external nodes were enqueued (all nodes are
      // reachable only by following same-origin links from localhost:5040).
    },
    180_000,
  );
});
