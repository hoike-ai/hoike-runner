import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { BrowserDriver } from '../../core/driver.js';
import type { Check, JourneyStep } from '../../control/types.js';
import { createAgentBrowserDriver } from './agent-browser-driver.js';
import { AB_BIN, closeBrowser, privateAgentBrowserEnv, probeServer, type ProbeServer } from './real-chrome.testkit.js';
import { engine, stepCtx } from '../../steps/test-kit.js';

// Opt-in: a real agent-browser and Chrome against test/fixtures/layout/*.html on a local server (127.0.0.1 only).
//   HOIKE_AB_BIN=/path/to/agent-browser pnpm vitest run src/medium/browser/layout.integration.test.ts
// The Groups iOS Studies case: on the web, "New study" is above the search field, nothing separates the search field from the list, the row menu is 44 by 44 and
// "New study" is on one line. On iOS the search field comes first, a "Read" section follows it, the row menu is 32 by 32 and "New study" wraps.
const FIXTURES = join(import.meta.dirname, '..', '..', '..', 'test', 'fixtures', 'layout');
const PAGES = {
  '/web': readFileSync(join(FIXTURES, 'studies-web.html'), 'utf8'),
  '/ios': readFileSync(join(FIXTURES, 'studies-ios.html'), 'utf8'),
};

const CHECKS: Check[] = [
  { kind: 'layout', id: 'order', a: { targetName: 'New study' }, b: { targetName: 'Search studies' }, relation: 'above' },
  { kind: 'layout', id: 'adjacent', a: { targetName: 'Search studies' }, b: { targetName: 'Chapter 3-4' }, relation: 'adjacent' },
  { kind: 'size', id: 'tap', target: { targetName: 'Row menu', locator: { ordinal: 1 } }, minWidthPx: 44, minHeightPx: 44 },
  { kind: 'size', id: 'oneline', target: { targetName: 'New study' }, maxLines: 1 },
  // The real LinkButton is inline-flex with an svg and a span, so its text is not a direct child of the element
  { kind: 'size', id: 'flexline', target: { targetName: 'Create study' }, maxLines: 1 },
];

describe.skipIf(!AB_BIN)('layout checks against a real browser', () => {
  const priv = privateAgentBrowserEnv();
  const session = `lay-${String(process.pid)}`;
  let server: ProbeServer;
  let driver: BrowserDriver;

  beforeAll(async () => {
    server = await probeServer(PAGES);
    driver = createAgentBrowserDriver(session, { binary: AB_BIN!, env: priv.env });
  });
  afterAll(async () => {
    await closeBrowser(driver as BrowserDriver | undefined, { session, dir: priv.dir });
    await (server as ProbeServer | undefined)?.close().catch(() => undefined);
    priv.cleanup();
  });

  const step = (checks: Check[]): JourneyStep => ({ event: { kind: 'wait' }, wait: { for: { kind: 'element', targetName: 'Search studies', state: 'present' } }, checks });
  const verdicts = (o: { checks: Array<{ id: string; status: string }> }): Record<string, string> => Object.fromEntries(o.checks.map((c) => [c.id.replace('step:', ''), c.status]));

  it('the web screen: every fact holds (opt-in)', async () => {
    await driver.open(`${server.origin}/web`);
    const outcome = await engine().execute(step(CHECKS), stepCtx(driver));
    expect(verdicts(outcome)).toMatchObject({ order: 'pass', adjacent: 'pass', tap: 'pass', oneline: 'pass', flexline: 'pass' });
    expect(outcome.status).toBe('pass');
  }, 120_000);

  it('the iOS screen: the order, the section between, the small tap target and the wrapping label each fail with numbers (opt-in)', async () => {
    await driver.open(`${server.origin}/ios`);
    const outcome = await engine().execute(step(CHECKS), stepCtx(driver));
    expect(outcome.status).toBe('fail');
    expect(verdicts(outcome)).toMatchObject({ order: 'fail', adjacent: 'fail', tap: 'fail', oneline: 'fail', flexline: 'fail' });
    const actual = (id: string): string => outcome.checks.find((c) => c.id === `step:${id}`)?.actual ?? '';
    expect(actual('order')).toMatch(/^"New study" is below "Search studies" \(its top is \d+ px, the bottom of "Search studies" is \d+ px\)$/);
    expect(actual('adjacent')).toBe('between "Search studies" and "Chapter 3-4": heading "Read"');
    expect(actual('tap')).toBe('"Row menu" is 32 px wide (at least 44 px asked for); "Row menu" is 32 px high (at least 44 px asked for)');
    expect(actual('oneline')).toBe('"New study" wraps to 2 lines (at most 1 allowed)');
    expect(actual('flexline')).toBe('"Create study" wraps to 2 lines (at most 1 allowed)');
  }, 120_000);

  it('one page call measures every target, off-screen ones included (opt-in)', async () => {
    await driver.open(`${server.origin}/web`);
    await driver.inspect!({ what: 'title' });
    const facts = await driver.layoutFacts!([{ role: 'button', name: 'New study', ordinal: 0 }, { role: 'link', name: 'Far study', ordinal: 0 }, { role: 'button', name: 'No such button', ordinal: 0 }]);
    expect(facts[0]).toMatchObject({ found: true, lines: 1 });
    expect(facts[1]).toMatchObject({ found: true });
    expect(facts[2]).toEqual({ found: false });
    expect(facts[1]!.box!.y).toBeGreaterThan(3000); // below the fold, and still measured
  }, 120_000);
});
