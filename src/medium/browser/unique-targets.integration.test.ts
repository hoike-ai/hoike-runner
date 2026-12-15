import { describe, it, expect, afterAll } from 'vitest';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { AgentBrowserDriver } from './agent-browser-driver.js';
import { AgentBrowserCli } from './cli.js';
import { resolveStep } from '../../screens/step-resolver.js';
import { identify } from '../../screens/identity.js';

// Opt-in: a real agent-browser (0.27.0) and Chrome against test/fixtures/unique-targets/pricing.html.
//   HOIKE_AB_BIN=/path/to/agent-browser CHROME_PATH=/path/to/chrome pnpm vitest run src/medium/browser/unique-targets.integration.test.ts
const BIN = process.env['HOIKE_AB_BIN'];
const PAGE = pathToFileURL(join(import.meta.dirname, '..', '..', '..', 'test', 'fixtures', 'unique-targets', 'pricing.html')).toString();

describe.skipIf(!BIN)('unique targets against a real browser', () => {
  const driver = new AgentBrowserDriver({ cli: new AgentBrowserCli({ session: `ut-it-${String(process.pid)}`, ...(BIN ? { binary: BIN } : {}) }) });
  afterAll(async () => { await driver.close().catch(() => undefined); });

  it('reads regions, resolves by region, clicks the menu link, and reports boxes for both links', async () => {
    await driver.open(PAGE);
    const snap = await driver.snapshot();
    const ident = identify(snap.elements);
    const members = ident.filter((e) => e.name === 'For members');
    expect(members.map((e) => e.identity)).toEqual([
      'link "For members" in banner > navigation "Main"', 'link "For members" in complementary', 'link "For members" in contentinfo',
    ]);
    expect(ident.filter((e) => e.name === 'Choose').map((e) => e.identity)).toEqual(['button "Choose" in main > region "Plans" #1', 'button "Choose" in main > region "Plans" #2']);

    // Without a locator the step is ambiguous: it never picks the first.
    const ambiguous = resolveStep({ event: { kind: 'click' }, targetName: 'For members' }, snap);
    expect(ambiguous.ok).toBe(false);

    // Boxes: one call, every ref, and the annotation matches the snapshot.
    const boxes = await driver.elementBoxes();
    expect(boxes.viewport.width).toBeGreaterThan(0);
    for (const m of members) {
      const b = boxes.byRef[m.ref];
      expect(b, m.identity).toBeDefined();
      expect(b!.role).toBe('link');
      expect(b!.name).toBe('For members');
      expect(b!.box.width).toBeGreaterThan(0);
    }
    expect(boxes.byRef[members[0]!.ref]!.box.y).toBeLessThan(boxes.byRef[members[2]!.ref]!.box.y);

    // A banner locator picks the menu link; the click lands on its page.
    const resolved = resolveStep({ event: { kind: 'click' }, targetName: 'For members', locator: { region: [{ role: 'banner' }] } }, snap);
    expect(resolved.ok).toBe(true);
    if (!resolved.ok) return;
    expect(resolved.target?.identity).toBe('link "For members" in banner > navigation "Main"');
    await driver.dispatch(resolved.event);
    expect((await driver.snapshot()).url).toContain('menu-members.html');
  }, 120_000);
});
