import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { redactSecrets } from '../session/redact.js';
import { runSecretsCommand, type SecretsCommandDeps } from './command.js';
import { liveSecrets } from './live.js';
import { saysYes } from './test-kit.js';

let home: string;
beforeEach(() => { home = mkdtempSync(join(tmpdir(), 'hoike-live-')); });
afterEach(() => { rmSync(home, { recursive: true, force: true }); });

const command = (argv: string[], value = ''): Promise<number> => {
  const deps: SecretsCommandDeps = { env: { HOME: home }, say: () => undefined, interactive: true, ask: async () => value, confirm: saysYes() };
  return runSecretsCommand(argv, deps);
};

describe('a running runner’s secrets', () => {
  it('sees a value that is set, replaced or unset, with no restart', async () => {
    const running = liveSecrets({ HOME: home }, () => undefined);
    expect(running.get('owner_password')).toBeUndefined();
    await command(['set', 'owner_password'], 'first-value-1');
    expect(running.get('owner_password')?.value).toBe('first-value-1');
    expect(running.names()).toEqual(['owner_password']);
    const held = running.values();
    await command(['set', 'owner_password'], 'second-value-2');
    expect(running.get('owner_password')?.value).toBe('second-value-2');
    // What was taken at the start redacts both the old value and the new one.
    expect(redactSecrets('first-value-1 second-value-2', held)).toBe('[redacted] [redacted]');
    await command(['unset', 'owner_password']);
    expect(running.get('owner_password')).toBeUndefined();
    expect(redactSecrets('second-value-2', running.values())).toBe('[redacted]');
  });

  it('keeps what it read when a later change can’t be read, and says so once', async () => {
    await command(['set', 'owner_password'], 'first-value-1');
    const said: string[] = [];
    const running = liveSecrets({ HOME: home }, (l) => said.push(l));
    writeFileSync(join(home, '.config', 'hoike-runner', 'secrets.json'), 'not json');
    expect(running.get('owner_password')?.value).toBe('first-value-1');
    expect(running.names()).toEqual(['owner_password']);
    expect(said).toHaveLength(1);
    expect(said[0]).not.toContain('first-value-1');
  });
});
