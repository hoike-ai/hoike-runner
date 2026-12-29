import { describe, it, expect } from 'vitest';
import { linkLeavesEnvironment } from './link-guard.js';
import { AgentBrowserDriver } from '../medium/browser/agent-browser-driver.js';
import type { BrowserDriver } from '../core/driver.js';

const ALLOWED = ['https://staging.example.com'];
const agent = (attr: unknown): BrowserDriver =>
  new AgentBrowserDriver({
    cli: { async run<T>(args: string[]): Promise<T> { return (args[1] === 'attr' ? attr : { url: 'https://staging.example.com/' }) as T; } },
  });

describe('linkLeavesEnvironment', () => {
  it('lets a target with no href (e.g. a button) be clicked', async () => {
    expect(await linkLeavesEnvironment(agent(null), '@e1', ALLOWED)).toEqual({ leaves: false });
    expect(await linkLeavesEnvironment(agent({ value: '' }), '@e1', ALLOWED)).toEqual({ leaves: false });
  });

  it('blocks, with a clear reason, an output shape it does not recognise', async () => {
    const r = await linkLeavesEnvironment(agent({ weird: true }), '@e1', ALLOWED);
    expect(r.leaves).toBe(true);
    expect(r.why).toMatch(/could not read where this link goes \(UnrecognisedAttrOutputError\)/);
  });

  it('blocks an off-origin address and allows an on-origin one', async () => {
    expect((await linkLeavesEnvironment(agent('https://example.com/'), '@e1', ALLOWED)).leaves).toBe(true);
    expect((await linkLeavesEnvironment(agent('/story'), '@e1', ALLOWED)).leaves).toBe(false);
  });

  it('is unrestricted without an allowlist', async () => {
    expect(await linkLeavesEnvironment(agent({ weird: true }), '@e1', undefined)).toEqual({ leaves: false });
  });
});
