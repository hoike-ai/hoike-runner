import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { noErrorSurface } from '../../core/structural-invariants.js';
import { ERROR_SURFACE_CASES } from './error-surface.testkit.js';
import { parseSnapshot, type AgentSnapshotData } from './snapshot.js';

// FIX-NOERROR2: on a real page an alert and a dialog are no elements, so the check has to read what the tree says of them. Every tree here is a real one.
const recorded = JSON.parse(readFileSync(new URL('./fixtures/error-surface.json', import.meta.url), 'utf8')) as Record<string, AgentSnapshotData>;
const read = (name: string) => parseSnapshot(recorded[name]!, 'https://app.test/', ERROR_SURFACE_CASES[name]!.title);

describe('ui/no-error-surface on recorded pages', () => {
  it.each(Object.entries(ERROR_SURFACE_CASES))('%s', (name, { says }) => {
    const found = noErrorSurface.check(read(name), {});
    if (says === undefined) expect(found).toBeNull();
    else expect(found?.message).toContain(`"${says}`);
  });

  it('a secret in a message is taken out before it is in the diff', () => {
    const found = noErrorSurface.check(read('alert with secrets'), {});
    expect(JSON.stringify(read('alert with secrets').messages)).toContain('abc123');
    expect(JSON.stringify(found)).not.toMatch(/abc123|abcdef123456/);
    expect(found?.actual).toMatchObject({ role: 'alert', name: expect.stringContaining('Error: Bearer [redacted]') as string });
  });

  it('a very long message does not grow the diff', () => {
    const page = { ...read('alert text'), messages: [{ role: 'alert', text: `Error: ${'row failed '.repeat(500_000)}` }] };
    expect(JSON.stringify(noErrorSurface.check(page, {})).length).toBeLessThan(1_000);
  });

  it('a message that is one link names the element, so the replay can point at it', () => {
    const page = read('error-summary link');
    const hit = noErrorSurface.check(page, {})?.actual as { ref?: string };
    expect(page.elements.find((e) => e.ref === hit.ref)?.name).toBe('Error: enter your email');
  });
});
