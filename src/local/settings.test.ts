import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { loadSettings, markSite } from './settings.js';

// `unattendedWrites` once let journeys from Hoʻike change a site. It means nothing now, but a file that has it must still load.

describe('unattendedWrites in an old settings file', () => {
  let dir = '';
  let file = '';
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'settings-')); file = join(dir, 'settings.json'); });
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); });
  const SITE = 'http://localhost:3000';
  const write = (site: object): void => { writeFileSync(file, JSON.stringify({ sites: [{ origin: SITE, marking: 'test', ...site }], allowOpenWrites: true, productionHosts: [] })); };

  it('a file with it, or without it, loads with no problem', () => {
    for (const site of [{}, { unattendedWrites: true }, { unattendedWrites: false }]) {
      write(site);
      const { settings, problem } = loadSettings(file);
      expect(problem).toBeUndefined();
      expect(settings.sites).toHaveLength(1);
    }
  });

  it('marking a site again drops the old key', () => {
    write({ unattendedWrites: true });
    const s = markSite(file, loadSettings(file).settings, SITE, 'test');
    expect(s.sites[0]).toEqual({ origin: SITE, marking: 'test' });
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual(JSON.parse(JSON.stringify(s)));
  });

  it('the refused hosts under their old name, `productionHosts`, stay refused, and are written under the new one', () => {
    writeFileSync(file, JSON.stringify({ sites: [], allowOpenWrites: false, productionHosts: ['www.books.test'] }));
    const { settings, problem } = loadSettings(file);
    expect([problem, settings.refusedHosts]).toEqual([undefined, ['www.books.test']]);
    markSite(file, settings, SITE, 'test');
    expect(JSON.parse(readFileSync(file, 'utf8'))).toMatchObject({ refusedHosts: ['www.books.test'] });
    writeFileSync(file, JSON.stringify({ sites: [], allowOpenWrites: false, refusedHosts: [], productionHosts: ['www.books.test'] }));
    expect(loadSettings(file).problem).toBeDefined();
  });
});
