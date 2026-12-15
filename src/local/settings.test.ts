import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { loadSettings, markSite } from './settings.js';

// The permission lives in the runner's own settings file, per site, and is off unless its owner wrote it there.

describe('unattendedWrites in the settings file', () => {
  let dir = '';
  let file = '';
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'ow1-')); file = join(dir, 'settings.json'); });
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); });
  const SITE = 'http://localhost:3000';
  const write = (site: object): void => { writeFileSync(file, JSON.stringify({ sites: [{ origin: SITE, marking: 'test', ...site }], allowOpenWrites: true, productionHosts: [] })); };

  it('a file from before it loads, and means no', () => {
    write({});
    const { settings, problem } = loadSettings(file);
    expect(problem).toBeUndefined();
    expect(settings.sites).toHaveLength(1);
    expect(settings.sites[0]!.unattendedWrites).not.toBe(true);
  });

  it('only `true` is yes: another value is a problem to fix, and nothing is allowed', () => {
    write({ unattendedWrites: true });
    expect(loadSettings(file).settings.sites[0]).toMatchObject({ unattendedWrites: true });
    write({ unattendedWrites: 'yes' });
    expect(loadSettings(file)).toMatchObject({ problem: expect.stringContaining('not valid'), settings: { sites: [] } });
  });

  it('marking a site never gives it; marking it live takes it away for good', () => {
    write({ unattendedWrites: true });
    let s = markSite(file, loadSettings(file).settings, SITE, 'test');
    expect(s.sites[0]).toMatchObject({ unattendedWrites: true });
    s = markSite(file, s, 'http://localhost:4000', 'test');
    expect(s.sites.find((x) => x.origin === 'http://localhost:4000')!.unattendedWrites).not.toBe(true);
    s = markSite(file, s, SITE, 'live');
    s = markSite(file, s, SITE, 'test');
    expect(s.sites.find((x) => x.origin === SITE)!.unattendedWrites).not.toBe(true);
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual(JSON.parse(JSON.stringify(s)));
  });
});
