import type { Release } from './release.js';

/**
 * The version as a person is shown it. `package.json`'s number rarely changes, so the release number and source commit stamped into the copy say which build is running.
 * Hoʻike is still told the plain version.
 */
export function buildLabel(version: string, { source, release }: Release): string {
  if (source === undefined) return `${version} (development build)`;
  const short = source.slice(0, 7);
  return release === undefined ? `${version} (${short})` : `${version} (release ${String(release)}, ${short})`;
}
