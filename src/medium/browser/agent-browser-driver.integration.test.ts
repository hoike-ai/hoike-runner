import { describe, it, expect, afterAll } from 'vitest';
import { execFileSync } from 'node:child_process';
import { writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createAgentBrowserDriver } from './agent-browser-driver.js';

function hasAgentBrowser(): boolean {
  try {
    execFileSync('agent-browser', ['--version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}
const HAS_AB = hasAgentBrowser();

const dir = mkdtempSync(join(tmpdir(), 'ab-it-'));
const fixture = join(dir, 'page.html');
writeFileSync(
  fixture,
  // The button mutates its own label on click so that the interactive-only
  // (-i) snapshot text changes, producing a different sig after dispatch.
  `<!doctype html><title>IT</title>
   <button id="go" onclick="this.textContent='clicked'">Sign in</button>`,
);
const session = `hoike-it-${process.pid}`;

describe.skipIf(!HAS_AB)('AgentBrowserDriver (integration, real browser)', () => {
  const driver = createAgentBrowserDriver(session);
  afterAll(async () => {
    await driver.close().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  });

  it('opens, snapshots interactive elements, clicks a ref, and observes the result', async () => {
    await driver.open(`file://${fixture}`);
    const before = await driver.snapshot();
    const btn = before.elements.find((e) => e.role === 'button');
    expect(btn).toBeDefined();
    await driver.dispatch({ kind: 'click', target: { ref: btn!.ref } });
    const after = await driver.snapshot();
    expect(after.url).toContain('page.html');
    // sig changes because the DOM text changed (idle -> clicked)
    expect(after.sig).not.toBe(before.sig);
  }, 60_000);
});
