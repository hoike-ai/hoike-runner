import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';
import { buildLabel } from './build.js';

const SOURCE = 'dab9076031f2d802dc4c36677d41323d22dfb318';

describe('the build a person is shown', () => {
  it('is the version, with the release number and the short source commit stamped into it', () => {
    expect(buildLabel('0.2.0', { source: SOURCE, release: 20261220224254 })).toBe('0.2.0 (release 20261220224254, dab9076)');
    expect(buildLabel('0.2.0', { source: SOURCE })).toBe('0.2.0 (dab9076)');
  });

  it('says so for a copy nothing was stamped into', () => {
    expect(buildLabel('0.2.0', {})).toBe('0.2.0 (development build)');
  });

  it('is what --version prints', async () => {
    const { stdout } = await promisify(execFile)(process.execPath, ['--import', 'tsx', 'src/bin/hoike-runner.ts', '--version'], {
      cwd: fileURLToPath(new URL('../../', import.meta.url)), timeout: 60_000,
    });
    expect(stdout).toMatch(/^hoike-runner \d+\.\d+\.\d+ \(development build\)\n$/);
  }, 90_000);
});
